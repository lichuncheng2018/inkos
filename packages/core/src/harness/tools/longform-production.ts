import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { Type, type Static } from "@mariozechner/pi-ai";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import type { PipelineRunner } from "../../pipeline/runner.js";
import type { ChapterProductionProgress, ChapterQualityStatus } from "../../pipeline/chapter-production-progress.js";
import type { ActionPayload } from "../../interaction/action-envelope.js";
import { DEFAULT_REVISE_MODE, type ReviseMode } from "../../agents/reviser.js";
import type { ActivatedSkillGuidance } from "../../agent/skill-tool.js";
import { defaultChapterLength } from "../../utils/length-metrics.js";
import { assertSafeBookId, deriveBookIdFromTitle } from "../../utils/book-id.js";
import { mergeActivatedSkillGuidance } from "../../skills/activations.js";
import { runAsWorkflowTrajectory } from "../../llm/agent-trajectory.js";
import {StateManager} from "../../state/manager.js";
import type {WorkManifest} from "../contracts.js";
import {BOOK_PLATFORM, type BookConfig} from "../../models/book.js";
import type { Observation } from "../../models/observation.js";
import { reviewChapterOpening } from "../../pipeline/opening-review.js";

interface LongformToolOptions {
  readonly activeWork?: {readonly work:WorkManifest;readonly projectRoot:string};
  readonly actionPayload?: ActionPayload;
  readonly language?: "zh" | "en";
  readonly activeSkills?: () => ReadonlyArray<ActivatedSkillGuidance>;
  readonly workerSkills?: (worker: string) => ReadonlyArray<ActivatedSkillGuidance>;
}

interface BookFoundationToolOptions extends LongformToolOptions {
  /** Resolves uploaded briefs when there is no active Work. */
  readonly projectRoot?: string;
  /** Initial control documents; without them author intent starts as the brief. */
  readonly authorIntent?: string;
  readonly currentFocus?: string;
}

const BookCreateParams = Type.Object({
  instruction: Type.String(),
  briefPath: Type.Optional(Type.String({ minLength: 1, description: "stored_path of an uploaded .md/.txt brief to pass verbatim; instruction is appended as additional requests." })),
  title: Type.Optional(Type.String()),
  bookId: Type.Optional(Type.String()),
  genre: Type.String({ minLength: 1, description: "The book's genre in the author's own words: a few words taken from the request or the brief, such as 玄幻修仙, 都市重生 or mystery. It selects the genre-specific writing guidance, and it is not read out of an uploaded brief, so state it here even when the brief names it." }),
  platform: Type.Optional(Type.String({ minLength: 1, description: "Target publishing platform. Defaults to 番茄小说 when omitted." })),
  language: Type.Optional(Type.Union([Type.Literal("zh"), Type.Literal("en")])),
  targetChapters: Type.Optional(Type.Integer({ minimum: 1 })),
  chapterWordCount: Type.Optional(Type.Integer({ minimum: 1 })),
  minChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Lower end of an explicitly requested per-chapter range. Preserve it as a Work constraint."})),
  maxChapterLength: Type.Optional(Type.Integer({minimum:1,description:"Upper end of an explicitly requested per-chapter range. Preserve it as a Work constraint."})),
});

const FoundationRevisionParams = Type.Object({
  instruction: Type.String(),
  bookId: Type.Optional(Type.String()),
});

const WriteChaptersParams = Type.Object({
  instruction: Type.String(),
  bookId: Type.Optional(Type.String()),
  startChapterNumber: Type.Integer({ minimum: 1, description: "First chapter in the requested writing range. Use the author's target, or inspect current progress for a request to continue. Existing chapters require revision, not another append." }),
  chapterCount: Type.Optional(Type.Integer({ minimum: 1 })),
  chapterWordCount: Type.Optional(Type.Integer({ minimum: 1, description: "Only when the author states a per-chapter length in this request. Omit to use the Work's configured chapter length and range." })),
  approvedOpening: Type.Optional(Type.String({ minLength: 1, description: "Verbatim opening prose that the author explicitly approved to continue from in chapter one. An automated review does not grant approval." })),
});

export async function resolveWriteNextToolParameters(input: {
  readonly projectRoot: string;
  readonly bookId: string;
  readonly instruction: string;
  readonly chapterCount?: number;
  readonly chapterWordCount?: number;
}): Promise<{
  readonly instruction: string;
  readonly bookId: string;
  readonly startChapterNumber: number;
  readonly chapterCount: number;
  readonly chapterWordCount?: number;
}> {
  return {
    instruction: input.instruction,
    bookId: input.bookId,
    startChapterNumber: await new StateManager(input.projectRoot).getNextChapterNumber(input.bookId),
    chapterCount: input.chapterCount ?? 1,
    ...(input.chapterWordCount !== undefined ? { chapterWordCount: input.chapterWordCount } : {}),
  };
}

const ReviewChapterParams = Type.Object({
  bookId: Type.Optional(Type.String()),
  chapterNumber: Type.Optional(Type.Integer({ minimum: 1 })),
});

const DraftOpeningParams = Type.Object({
  bookId: Type.Optional(Type.String()),
  instruction: Type.Optional(Type.String({ description: "Only the author's explicit requirements for this opening." })),
});

const ReviewOpeningParams = Type.Object({
  bookId: Type.Optional(Type.String()),
  content: Type.String({ minLength: 1, description: "Exact opening or first-chapter prose. Only its first 500 characters are sent to the reviewer." }),
});

const ReviseChapterParams = Type.Object({
  selection: Type.Optional(Type.Object({
    reviewedContentHash: Type.String({ minLength: 1 }),
    issueIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  }, { additionalProperties: false })),
  targetText:Type.Optional(Type.String({minLength:1,description:'Exact unique source excerpt to replace, without display line-number prefixes. Required for AIGC/Zhuque yellow or suspected spans so surrounding prose stays unchanged. Several spans: one call per excerpt, or list them in instruction and omit this field.'})),
  instruction: Type.String(),
  bookId: Type.Optional(Type.String()),
  chapterNumber: Type.Optional(Type.Integer({ minimum: 1 })),
  mode: Type.Optional(Type.Union([
    Type.Literal("spot-fix"), Type.Literal("polish"), Type.Literal("rewrite"),
    Type.Literal("rework"), Type.Literal("anti-detect"), Type.Literal("regenerate"),
  ])),
});

const StyleGuideParams = Type.Object({
  referenceText: Type.String({ minLength: 1, description: "User-provided reference prose used only to derive an operational style guide." }),
  sourceName: Type.Optional(Type.String({ description: "Human-readable reference source name." })),
});

function textResult<T>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details };
}

function chapterQualityStatus(observations: readonly Observation[], unavailable = false): ChapterQualityStatus {
  const contentFindings = observations.filter(({ category }) => category === undefined || category === "quality");
  if (contentFindings.some(({ assessment }) => assessment === "issue")) return "needs_attention";
  if (unavailable || contentFindings.some(({ assessment }) => assessment === "unavailable")) return "unavailable";
  return "checks_passed";
}

function resolveBookId(tool: string, requested: string | undefined, activeBookId: string | null): string {
  const id = assertSafeBookId(requested ?? activeBookId ?? "", `${tool}.bookId`);
  if (!id) throw new Error(`${tool} requires an active Work or bookId.`);
  if (requested && activeBookId && id !== activeBookId) {
    throw new Error(`${tool}.bookId must match the active Work.`);
  }
  return id;
}

function activatedSkills(options: LongformToolOptions, worker: string): ActivatedSkillGuidance[] {
  return mergeActivatedSkillGuidance(
    options.workerSkills?.(worker) ?? [],
    options.activeSkills?.() ?? [],
  );
}

function runPipeline<T>(
  pipeline: PipelineRunner,
  signal: AbortSignal | undefined,
  options: LongformToolOptions,
  task: () => Promise<T>,
): Promise<T> {
  return runAsWorkflowTrajectory(() => pipeline.runWithAgentContext({
    signal,
    workerSkills: (agent) => activatedSkills(options, agent),
  }, task));
}

function progress(onUpdate: AgentToolUpdateCallback | undefined, message: string): void {
  onUpdate?.(textResult(message, undefined));
}

/** Only chat uploads qualify: other project files include .inkos/secrets.json. */
async function readUploadedBrief(projectRoot: string | undefined, briefPath: string): Promise<string> {
  if (!projectRoot) throw new Error("create_book.briefPath requires a project root.");
  const path = resolve(projectRoot, briefPath);
  const withinUploads = relative(resolve(projectRoot, ".inkos", "uploads"), path);
  if (isAbsolute(briefPath) || !withinUploads || withinUploads.startsWith("..") || isAbsolute(withinUploads)
    || !/\.(md|markdown|txt)$/i.test(path)) {
    throw Object.assign(new Error("create_book.briefPath must name an uploaded .md or .txt file under .inkos/uploads/."), { code: "BRIEF_PATH_INVALID" });
  }
  const brief = (await readFile(path, "utf8")).trim();
  if (!brief) throw Object.assign(new Error(`The uploaded brief ${briefPath} is empty.`), { code: "BRIEF_EMPTY" });
  return brief;
}

function briefWithChatRequests(brief: string, instruction: string, language: "zh" | "en"): string {
  const requests = instruction.trim();
  if (!requests || requests === brief) return brief;
  return `${brief}\n\n## ${language === "en" ? "Additional requests from the creation chat" : "建书对话补充"}\n${requests}`;
}

export function createBookFoundationTool(
  pipeline: PipelineRunner,
  options: BookFoundationToolOptions = {},
): AgentTool<typeof BookCreateParams> {
  return {
    name: "create_book",
    label: "Create long-form Work",
    description: options.activeWork
      ? "Initialize the current long-form Work's native book configuration and foundation. Preserve its Work ID; provide genre, targetChapters, chapterWordCount, and any specified platform from the user's request or brief. The platform defaults to 番茄小说. An uploaded brief reaches the foundation as prose, so these fields are not read out of it. An initialized book cannot be overwritten."
      : "Create one long-form Work foundation from the confirmed instruction.",
    parameters: BookCreateParams,
    async execute(_toolCallId, params: Static<typeof BookCreateParams>, signal, onUpdate) {
        const payload = options.actionPayload?.createBook;
        const title = options.activeWork?.work.title || payload?.title?.trim() || params.title?.trim();
        if (!title) throw new Error("create_book requires title.");
        const id = options.activeWork ? resolveBookId("create_book",params.bookId,options.activeWork.work.id) : payload?.title
          ? deriveBookIdFromTitle(payload.title) || `book-${Date.now().toString(36)}`
          : params.bookId
            ? assertSafeBookId(params.bookId, "create_book.bookId")
            : deriveBookIdFromTitle(title) || `book-${Date.now().toString(36)}`;
        let existing:BookConfig|undefined;
        if(options.activeWork){
          const state=new StateManager(options.activeWork.projectRoot);
          if(await state.isCompleteBookDirectory(state.bookDir(id)))throw Object.assign(new Error("The current book is already initialized; use its foundation or chapter revision action."),{code:"BOOK_ALREADY_INITIALIZED"});
          try{existing=await state.loadBookConfig(id);}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
        }
        // Genre picks the genre-specific Skills for every later chapter, so a missing one is asked for, not defaulted.
        const genre = payload?.genre?.trim() || params.genre?.trim() || existing?.genre?.trim();
        if (!genre) throw Object.assign(new Error("create_book requires genre: state the book's genre in a few of the author's own words, taken from the request or the brief."), { code: "BOOK_GENRE_REQUIRED" });
        const language = existing?.language ?? (options.activeWork ? options.activeWork.work.language==="en"?"en":"zh" : payload?.language ?? params.language ?? options.language ?? "zh");
        const skills = activatedSkills(options, "architect");
        const now = new Date().toISOString();
        progress(onUpdate, `Creating foundation for "${id}"...`);
        const book = {
          ...existing,
          id,
          title,
          genre,
          platform: payload?.platform?.trim() || params.platform?.trim() || existing?.platform || BOOK_PLATFORM,
          language,
          status: "outlining",
          targetChapters: payload?.targetChapters ?? params.targetChapters ?? existing?.targetChapters ?? 500,
          chapterWordCount: payload?.chapterWordCount ?? params.chapterWordCount ?? existing?.chapterWordCount ?? defaultChapterLength(language),
          minChapterLength:payload?.minChapterLength??params.minChapterLength??existing?.minChapterLength,
          maxChapterLength:payload?.maxChapterLength??params.maxChapterLength??existing?.maxChapterLength,
          createdAt: existing?.createdAt ?? options.activeWork?.work.createdAt ?? now,
          updatedAt: now,
        } as const;
        const briefPath = payload?.briefPath ?? params.briefPath;
        const externalContext = briefPath
          ? briefWithChatRequests(await readUploadedBrief(options.activeWork?.projectRoot ?? options.projectRoot, briefPath), params.instruction, language)
          : params.instruction;
        await runPipeline(pipeline, signal, options, () => (
          pipeline.initBook(book, {
            externalContext,
            authorIntent: options.authorIntent?.trim() || undefined,
            currentFocus: options.currentFocus?.trim() || undefined,
          })
        ));
        return textResult(`Created long-form Work "${title}" (${id}).`, {
          kind: "book_created",
          workId: id,
          bookId: id,
          title,
          skillIds: skills.map((skill) => skill.skill.id),
        });
    },
  };
}

export function createFoundationRevisionTool(
  pipeline: PipelineRunner,
  activeBookId: string,
  options: LongformToolOptions = {},
): AgentTool<typeof FoundationRevisionParams> {
  return {
    name: "revise_foundation",
    label: "Revise foundation",
    description: "Rebuild the active Work foundation from an explicit revision instruction.",
    parameters: FoundationRevisionParams,
    async execute(_toolCallId, params: Static<typeof FoundationRevisionParams>, signal, onUpdate) {
        const bookId = resolveBookId("revise_foundation", params.bookId, activeBookId);
        const skills = activatedSkills(options, "architect");
        progress(onUpdate, `Revising foundation for "${bookId}"...`);
        await runPipeline(pipeline, signal, options, () => pipeline.reviseFoundation(bookId, params.instruction));
        return textResult(`Revised foundation for "${bookId}".`, {
          kind: "foundation_revised",
          bookId,
          skillIds: skills.map((skill) => skill.skill.id),
        });
    },
  };
}

export function createWriteChaptersTool(
  pipeline: PipelineRunner,
  activeBookId: string | null,
  options: LongformToolOptions = {},
): AgentTool<typeof WriteChaptersParams> {
  return {
    name: "write_chapters",
    label: "Write chapters",
    description: "Write a specific consecutive range of new chapters. startChapterNumber must match the next unwritten chapter; an existing or skipped range is rejected before generation. Inspect existing chapters for review, revision or export instead of resending an already completed writing range. The pipeline reviews the prose, applies focused revisions supported by the cited source, then publishes accepted chapters and story state. A stopped range preserves already published chapters and reports the reason. Call revise_chapter separately only if the user requests a revision.",
    parameters: WriteChaptersParams,
    async execute(_toolCallId, params: Static<typeof WriteChaptersParams>, signal, onUpdate) {
        const bookId = resolveBookId("write_chapters", params.bookId, activeBookId);
        const count = params.chapterCount ?? 1;
        const skills = activatedSkills(options, "writer");
        const instruction = params.instruction?.trim() ?? "";
        const continueCommand = /^(?:写下一章|write (?:the )?next(?: chapter)?)[。.!！]?$/iu.test(instruction);
        let chapterProduction: ChapterProductionProgress = {
          startChapterNumber: params.startChapterNumber, requestedCount: count, completedCount: 0, chapters: [],
        };
        const report = (message: string) => onUpdate?.(textResult(message, { chapterProduction }));
        report("");
        const results = await runPipeline(pipeline, signal, options, () => pipeline.writeChapters(bookId, count, {
          startChapterNumber: params.startChapterNumber,
          wordCount: params.chapterWordCount,
          approvedOpening: params.approvedOpening,
          externalContext: continueCommand ? undefined : instruction || undefined,
          onStage(chapterNumber, stage, status) {
            const last = chapterProduction.chapters.at(-1);
            const existing = last?.chapterNumber === chapterNumber ? last : undefined;
            const chapter = { ...existing, chapterNumber, stages: { ...existing?.stages, [stage]: status } };
            chapterProduction = {
              ...chapterProduction,
              chapters: [...(existing ? chapterProduction.chapters.slice(0, -1) : chapterProduction.chapters), chapter],
            };
            report("");
          },
          onChapterComplete(result, completed, total) {
            const last = chapterProduction.chapters.at(-1);
            const existing = last?.chapterNumber === result.chapterNumber ? last : undefined;
            const chapter: ChapterProductionProgress["chapters"][number] = {
              chapterNumber: result.chapterNumber,
              stages: { ...existing?.stages, save: "completed" },
              completion: {
                qualityStatus: chapterQualityStatus(result.review.observations, result.review.unavailable || !result.review.reviewedContentHash),
                stateProjection: result.pendingStateProjection ? "pending" : "applied",
              },
            };
            chapterProduction = {
              ...chapterProduction,
              completedCount: completed,
              chapters: [...(existing ? chapterProduction.chapters.slice(0, -1) : chapterProduction.chapters), chapter],
            };
            report(`Saved chapter ${result.chapterNumber} (${completed}/${total}).${result.pendingStateProjection ? " Story state is pending before continuation." : ""}`);
          },
        }));
        const first = results[0];
        const observations = results.flatMap((result) => result.review.observations);
        const checked=results.filter(result=>result.delivery);
        const delivery=checked.length?{
          status:checked.some(result=>result.delivery!.status==="needs_revision")?"needs_revision":"checks_passed",
          chapters:checked.map(result=>({chapterNumber:result.chapterNumber,...result.delivery})),
        }:undefined;
        const qualityStatus = chapterQualityStatus(observations, results.some((result) => result.review.unavailable || !result.review.reviewedContentHash));
        const revisionApplied = results.some(result=>result.revisionApplied === true);
        const revisionSummary = revisionApplied ? "Automatic prose changes were applied." : "No automatic prose changes were reported.";
        const qualitySummary = qualityStatus === "needs_attention" ? "Quality review needs attention." : qualityStatus === "unavailable" ? "Quality review was unavailable." : "No unresolved quality issue was reported.";
        const stateProjection = results.some(result => result.pendingStateProjection) ? "pending" : "applied";
        const projectionSummary = stateProjection === "pending" ? " Story state is pending before continuation." : "";
        return textResult(`Saved ${results.length} chapter(s) for "${bookId}". ${revisionSummary} ${qualitySummary}${projectionSummary}`, {
          kind: results.length === 1 ? "chapter_written" : "chapters_written",
          workId: bookId,
          bookId,
          requestedCount: count,
          startChapterNumber: params.startChapterNumber,
          endChapterNumber: results.at(-1)?.chapterNumber ?? params.startChapterNumber,
          completedCount: results.length,
          ...(results.at(-1)?.workCompleted ? { workCompleted: true } : {}),
          revisionApplied,
          qualityStatus,
          stateProjection,
          chapterProduction,
          reviewedChapters: results.flatMap(result=>!result.review.unavailable&&result.review.reviewedContentHash
            ?[{chapterNumber:result.chapterNumber,contentHash:result.review.reviewedContentHash}]:[]),
          ...(delivery?{delivery}:{}),
          observations,
          skillIds: skills.map((skill) => skill.skill.id),
          ...(results.length === 1 && first
            ? {
                chapterNumber: first.chapterNumber,
                title: first.title,
                wordCount: first.wordCount,
                ...(first.openingReview ? { openingReview: first.openingReview } : {}),
                ...(first.contextTrace ? { contextTrace: first.contextTrace } : {}),
              }
            : {}),
          chapters: results.map((result) => ({
            chapterNumber: result.chapterNumber,
            title: result.title,
            wordCount: result.wordCount,
            revisionApplied: result.revisionApplied === true,
            qualityStatus: chapterQualityStatus(result.review.observations, result.review.unavailable || !result.review.reviewedContentHash),
            observations: result.review.observations,
            ...(result.openingReview ? { openingReview: result.openingReview } : {}),
            ...(result.pendingStateProjection ? {pendingStateProjection:result.pendingStateProjection} : {}),
            ...(result.contextTrace ? { contextTrace: result.contextTrace } : {}),
          })),
        });
    },
  };
}

export function createDraftChapterOpeningTool(
  pipeline: PipelineRunner,
  activeBookId: string,
  options: LongformToolOptions = {},
): AgentTool<typeof DraftOpeningParams> {
  return {
    name: "draft_chapter_opening",
    label: "Draft the first 500 characters",
    description: "Draft only the first-chapter opening and independently assess its reading quality. Use for an opening-only request. It does not change the saved chapter or story state.",
    parameters: DraftOpeningParams,
    async execute(_toolCallId, params, signal) {
      const bookId = resolveBookId("draft_chapter_opening", params.bookId, activeBookId);
      const opening = await runPipeline(pipeline, signal, options, () => pipeline.draftChapterOpening(bookId, params.instruction?.trim() || undefined));
      return textResult(opening.content, { kind: "chapter_opening_draft", workId: bookId, ...opening, openingReview: opening.review });
    },
  };
}

export function createReviewChapterOpeningTool(
  pipeline: PipelineRunner,
  activeBookId: string,
  options: LongformToolOptions = {},
): AgentTool<typeof ReviewOpeningParams> {
  return {
    name: "review_chapter_opening",
    label: "Blind review of the first 500 characters",
    description: "Assess an opening independently from the outline, author notes, later prose and full-chapter continuity review. Pass exact prose, not descriptions or prior review findings.",
    parameters: ReviewOpeningParams,
    async execute(_toolCallId, params, signal) {
      const bookId = resolveBookId("review_chapter_opening", params.bookId, activeBookId);
      const review = await runPipeline(pipeline, signal, options, () => reviewChapterOpening(
        pipeline.createAgentContext("chapter-opening-reviewer", bookId), params.content, options.language ?? "zh",
      ));
      return textResult(review.summary, { kind: "chapter_opening_review", workId: bookId, openingReview: review });
    },
  };
}

export function createReviewChapterTool(
  pipeline: PipelineRunner,
  activeBookId: string,
  options: LongformToolOptions = {},
): AgentTool<typeof ReviewChapterParams> {
  return {
    name: "review_chapter",
    label: "Review chapter",
    description: "Review one persisted chapter and record evidence-backed observations.",
    parameters: ReviewChapterParams,
    async execute(_toolCallId, params: Static<typeof ReviewChapterParams>, signal) {
        const bookId = resolveBookId("review_chapter", params.bookId, activeBookId);
        const skills = activatedSkills(options, "auditor");
        const review = await runPipeline(pipeline, signal, options, () => pipeline.reviewChapter(bookId, params.chapterNumber));
        return textResult(`Reviewed chapter ${review.chapterNumber}; ${review.observations.length} observation(s).`, {
          kind: "chapter_review",
          workId: bookId,
          bookId,
          chapterNumber: review.chapterNumber,
          summary: review.summary,
          observations: review.observations,
          ...(review.reviewedArtifact?{reviewedArtifact:review.reviewedArtifact}:{}),
          ...(review.delivery?{delivery:review.delivery}:{}),
          skillIds: skills.map((skill) => skill.skill.id),
        });
    },
  };
}

export function createReviseChapterTool(
  pipeline: PipelineRunner,
  activeBookId: string,
  options: LongformToolOptions = {},
): AgentTool<typeof ReviseChapterParams> {
  return {
    name: "revise_chapter",
    label: "Revise chapter",
    description: "Revise one persisted chapter using source-bound edits by default. Default mode is spot-fix. For AIGC/Zhuque yellow or suspected excerpts, set mode=spot-fix and bind targetText to each flagged source excerpt so surrounding prose stays unchanged; several spans may be separate calls. Use mode=regenerate only when the author explicitly asks to generate that existing chapter again from its plan and canon; do not pass targetText. Use rewrite for an author-authorized rewrite of the existing prose. Check changedRegion for the actual edit and editPermission for the author's allowed original selections. A wider delegated instruction cannot change protected passages; do not keep retrying edits outside those selections. Use polish, rework or anti-detect only when the user asked for that kind of change, never to clear a fresh chapter's review observations.",
    parameters: ReviseChapterParams,
    async execute(_toolCallId, params: Static<typeof ReviseChapterParams>, signal) {
        const bookId = resolveBookId("revise_chapter", params.bookId, activeBookId);
        const skills = activatedSkills(options, "reviser");
        if (params.selection && ((params.mode ?? DEFAULT_REVISE_MODE) !== "spot-fix" || params.targetText !== undefined)) {
          throw Object.assign(new Error("Selected review issues require spot-fix mode and cannot be combined with a separate target text."), {code:"CHAPTER_REVIEW_SELECTION_MODE_INVALID"});
        }
        if (params.mode === "regenerate" && params.targetText !== undefined) {
          throw Object.assign(new Error("regenerate mode replaces a complete chapter and cannot target a source excerpt."), {code:"CHAPTER_REGENERATE_TARGET_NOT_SUPPORTED"});
        }
        if (params.mode === "regenerate") {
          const result = await runPipeline(pipeline, signal, options, () => pipeline.regenerateChapter(bookId, params.chapterNumber, params.instruction));
          return textResult(
            result.changed ? `Regenerated chapter ${result.chapterNumber} from its plan and canon.` : `Chapter ${result.chapterNumber} was unchanged.`,
            {
              kind: "chapter_revision",
              workId: bookId,
              bookId,
              chapterNumber: result.chapterNumber,
              mode: "regenerate",
              wordCount: result.wordCount,
              changed: result.changed,
              revisionApplied: result.changed,
              changedRegion: result.changedRegion,
              observations: result.observations,
              qualityStatus: chapterQualityStatus(result.observations, !result.reviewedContentHash),
              reviewedChapters: result.reviewedContentHash ? [{chapterNumber:result.chapterNumber,contentHash:result.reviewedContentHash}] : [],
              ...(result.delivery ? {delivery:result.delivery} : {}),
              skillIds: skills.map((skill) => skill.skill.id),
            },
          );
        }
        const mode = (params.mode ?? DEFAULT_REVISE_MODE) as ReviseMode;
        const result = await runPipeline(
          pipeline,
          signal,
          options,
          () => pipeline.reviseDraft(bookId, params.chapterNumber, mode, params.instruction,{targetText:params.targetText},params.selection),
        );
        return textResult(
          result.changed ? `Revised chapter ${result.chapterNumber}.` : `Chapter ${result.chapterNumber} was unchanged.`,
          {
            kind: "chapter_revision",
            workId: bookId,
            bookId,
            chapterNumber: result.chapterNumber,
            mode,
            wordCount: result.wordCount,
            changed: result.changed,
            changedRegion:result.changedRegion,
            ...(result.editPermission ? {editPermission:result.editPermission} : {}),
            observations: result.observations,
            qualityStatus: chapterQualityStatus(result.observations, !result.reviewedContentHash),
            reviewedChapters:result.reviewedContentHash?[{chapterNumber:result.chapterNumber,contentHash:result.reviewedContentHash}]:[],
            ...(result.delivery?{delivery:result.delivery}:{}),
            skillIds: skills.map((skill) => skill.skill.id),
          },
        );
    },
  };
}

export function createGenerateStyleGuideTool(
  pipeline: PipelineRunner,
  activeBookId: string,
  options: LongformToolOptions = {},
): AgentTool<typeof StyleGuideParams> {
  return {
    name: "generate_style_guide",
    label: "Generate style guide",
    description: "Compile user-provided reference prose into an operational style guide for the active Work and persist it as a revisioned artifact.",
    parameters: StyleGuideParams,
    async execute(_toolCallId, params, signal) {
      const bookId = resolveBookId("generate_style_guide", undefined, activeBookId);
      const skills = activatedSkills(options, "style-guide");
      const guide = await runPipeline(
        pipeline,
        signal,
        options,
        () => pipeline.generateStyleGuide(bookId, params.referenceText, params.sourceName),
      );
      return textResult(`Generated style guide for "${bookId}".`, {
        kind: "style_guide_generated",
        workId: bookId,
        bookId,
        sourceName: params.sourceName,
        guideLength: guide.length,
        skillIds: skills.map((skill) => skill.skill.id),
      });
    },
  };
}
