import { BaseAgent } from "./base.js";
import { ReviserAgent } from "./reviser.js";
import {renderChapterDocument} from '../utils/chapter-document.js';
import type { BookConfig } from "../models/book.js";
import type { BookRules } from "../models/book-rules.js";
import { buildWriterSystemPrompt } from "./writer-prompts.js";
import { chapterTitleGuidance } from "../prompts/chapter-title.js";
import { buildSettlerSystemPrompt, buildSettlerUserPrompt } from "./settler-prompts.js";
import { createSettlementToolSchema, normalizeSettlementSubmission, validateSettlementHookIds } from "./settler-tool.js";
import { readBookRules } from "./rules-reader.js";
import { readChapterHeading } from "../utils/chapter-splitter.js";
import { stripLeadingThinkBlock } from "../llm/think-tag-stripper.js";
import { runWorkerAgent } from "../agent/worker-agent.js";
import type { ChapterIntent, ChapterMemo, ContextPackage } from "../models/input-governance.js";
import type { LengthSpec } from "../models/length-governance.js";
import type { ChapterMeta } from "../models/chapter.js";
import { RuntimeStateDeltaSchema, type RuntimeStateDelta } from "../models/runtime-state.js";
import { buildLengthSpec, countChapterLength, assertChapterLength, chapterLengthDelivery } from "../utils/length-metrics.js";
import {
  buildRuntimeStateArtifacts,
  buildRuntimeStateArtifactsFromSnapshot,
  loadRuntimeStateSnapshot,
  loadRuntimeStateSnapshotAtChapter,
  runtimeProjectionWrites, type RuntimeStateArtifacts,
} from "../state/runtime-state-store.js";
import type { RuntimeStateSnapshot } from "../state/state-reducer.js";
import { renderMemoAsNarrativeBlock, renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import { previousChapterTail, renderWriterContext, selectWriterContext } from "../utils/writer-context.js";
import { readPreviousEndingExcerpt } from "../utils/planning-materials.js";
import { currentExecutionAuthorRequest } from "../harness/execution-evidence.js";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { commitAtomicFileSet, type AtomicFileWrite } from "../utils/atomic-file-set.js";
import {
  renderChapterSummariesProjection,
  renderCurrentStateProjection,
  renderHooksProjection,
} from "../state/state-projections.js";


export interface WriteChapterInput {
  readonly book: BookConfig;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly externalContext?: string;
  readonly chapterIntent: string;
  readonly chapterMemo: ChapterMemo;
  readonly chapterIntentData?: ChapterIntent;
  readonly contextPackage: ContextPackage;
  readonly lengthSpec?: LengthSpec;
  readonly planCorrection?: string;
  readonly wordCountOverride?: number;
  readonly temperatureOverride?: number;
  readonly candidateDraft?: {readonly title?:string;readonly content:string};
  readonly onCandidate?: (draft:{title:string;content:string})=>Promise<void>;
}

export interface SettleChapterStateInput {
  readonly book: BookConfig;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly content: string;
  readonly allowReapply?: boolean;
  readonly allowNewHooks?: boolean;
  readonly baselineChapter?: number;
  readonly baselineSnapshot?: RuntimeStateSnapshot;
  readonly chapterIntent: string;
  readonly contextPackage: ContextPackage;
  readonly validationFeedback?: string;
}

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface ChapterDraft {
  readonly title: string;
  readonly content: string;
  readonly tokenUsage?: TokenUsage;
}

export interface WriteChapterOutput {
  readonly chapterNumber: number;
  readonly title: string;
  readonly content: string;
  readonly wordCount: number;
  readonly postSettlement: string;
  readonly runtimeStateDelta: RuntimeStateDelta;
  readonly runtimeStateSnapshot: RuntimeStateSnapshot;
  readonly updatedState: string;
  readonly updatedHooks: string;
  readonly updatedChapterSummaries: string;
  readonly runtimeStateApplied: boolean;
  readonly tokenUsage?: TokenUsage;
}

export class WriterAgent extends BaseAgent {
  get name(): string {
    return "writer";
  }

  private localize(language: "zh" | "en", messages: { zh: string; en: string }): string {
    return language === "en" ? messages.en : messages.zh;
  }

  private logInfo(language: "zh" | "en", messages: { zh: string; en: string }): void {
    this.ctx.logger?.info(this.localize(language, messages));
  }

  private logWarn(language: "zh" | "en", messages: { zh: string; en: string }): void {
    this.ctx.logger?.warn(this.localize(language, messages));
  }

  async draftChapter(input: WriteChapterInput): Promise<ChapterDraft> {
    const { book, bookDir, chapterNumber } = input;

    const [styleGuide, previousChapter] = await Promise.all([
      this.readFileOrDefault(join(bookDir, "story/style_guide.md")),
      readPreviousEndingExcerpt(bookDir, chapterNumber),
    ]);

    const parsedBookRules = await readBookRules(bookDir);
    const bookRules = parsedBookRules.rules;
    const bookRulesBody = parsedBookRules.body;

    const resolvedLanguage = book.language;
    const targetWords = input.lengthSpec?.target ?? input.wordCountOverride ?? book.chapterWordCount;
    const resolvedLengthSpec = input.lengthSpec ?? buildLengthSpec(targetWords, resolvedLanguage, book);
    if (!input.chapterIntent || !input.chapterMemo || !input.contextPackage) {
      throw new Error("Writer requires governed chapter intent, memo, and context package.");
    }
    // ── Phase 1: Creative writing ──
    const creativeSystemPrompt = buildWriterSystemPrompt(
      book, bookRules, bookRulesBody, styleGuide,
      resolvedLanguage,
      resolvedLengthSpec,
    );

    const creativeUserPrompt = this.buildGovernedUserPrompt({
      chapterNumber,
      chapterMemo: input.chapterMemo,
      contextPackage: input.contextPackage,
      externalContext: input.externalContext,
      planCorrection: input.planCorrection,
      previousChapter,
      lengthSpec: resolvedLengthSpec,
      language: book.language,
      autonomous: book.autonomousLongform,
    });

    const creativeTemperature = input.temperatureOverride;

    this.logInfo(resolvedLanguage, {
      zh: `阶段 1：创作正文（第${chapterNumber}章）`,
      en: `Phase 1: creative writing for chapter ${chapterNumber}`,
    });

    let creativeSubmission: {title:string;content:string};
    let creativeUsage: TokenUsage = {promptTokens:0,completionTokens:0,totalTokens:0};
    if (input.candidateDraft?.content.trim()) {
      const content=input.candidateDraft.content.trim();
      const title=input.candidateDraft.title?.trim() || (await this.titleUntitledDraft(content,resolvedLanguage,input.externalContext)).title;
      creativeSubmission={title,content};
    } else {
      // Keep long-form prose on the text channel; structured arguments made it
      // read more mechanically while the title can be recovered separately.
      const creativeResponse = await this.chat(
        [
          { role: "system", content: creativeSystemPrompt },
          { role: "user", content: creativeUserPrompt },
        ],
        { temperature: creativeTemperature },
      );
      const draft = parseChapterDraftText(creativeResponse.content);
      if (!draft.content) {
        throw Object.assign(new Error("Writer returned no chapter prose."), { code: "CHAPTER_BODY_EMPTY" });
      }
      const titled = draft.title
        ? { title: draft.title, usage: undefined }
        : await this.titleUntitledDraft(draft.content, resolvedLanguage, input.externalContext);
      creativeSubmission={title:titled.title,content:draft.content};
      creativeUsage = {
        promptTokens: creativeResponse.usage.promptTokens + (titled.usage?.promptTokens ?? 0),
        completionTokens: creativeResponse.usage.completionTokens + (titled.usage?.completionTokens ?? 0),
        totalTokens: creativeResponse.usage.totalTokens + (titled.usage?.totalTokens ?? 0),
      };
    }
    await input.onCandidate?.(creativeSubmission);
    const length = chapterLengthDelivery(countChapterLength(creativeSubmission.content,resolvedLengthSpec.countingMode),resolvedLengthSpec);
    if (!book.autonomousLongform && length?.status === "needs_revision") {
      const sourceReplacementCount=creativeSubmission.content.split('\uFFFD').length-1;
      const repaired = await new ReviserAgent(this.ctx).reviseChapter(
        bookDir, creativeSubmission.content, chapterNumber, [], "rewrite", book.genre, {
          language:resolvedLanguage,
          chapterTitle:creativeSubmission.title,
          lengthSpec:resolvedLengthSpec,
          contextPackage:{chapter:chapterNumber,selectedContext:[{
            source:"length-check",protection:"protected",
            reason:"The saved chapter does not meet the original explicit length bounds.",
            excerpt:"Revise this existing chapter to satisfy its length contract. Preserve its core events, causal connections, character motives and ending. Do not add new scenes or expand the chapter task.",
          }]},
          onCandidate:async content=>{
            const replacementCount=content.split('\uFFFD').length-1;
            if(replacementCount>sourceReplacementCount){
              const problem={code:'CHAPTER_REPAIR_TEXT_DAMAGED',replacementCount,sourceReplacementCount,
                instruction:'The length repair introduced Unicode replacement characters. Consult the original wording and resubmit readable prose within the requested length.'};
              throw Object.assign(new Error(JSON.stringify(problem)),problem);
            }
            await input.onCandidate?.({title:creativeSubmission.title,content});
          },
        },
      );
      creativeSubmission = {...creativeSubmission,content:repaired.revisedContent};
      if (repaired.tokenUsage) creativeUsage = {
        promptTokens:creativeUsage.promptTokens+repaired.tokenUsage.promptTokens,
        completionTokens:creativeUsage.completionTokens+repaired.tokenUsage.completionTokens,
        totalTokens:creativeUsage.totalTokens+repaired.tokenUsage.totalTokens,
      };
    }
    if (!book.autonomousLongform) assertChapterLength(creativeSubmission.content,resolvedLengthSpec);
    return { ...creativeSubmission, tokenUsage: creativeUsage };
  }

  async writeChapter(input: WriteChapterInput): Promise<WriteChapterOutput> {
    const { book, bookDir, chapterNumber } = input;
    const runtimeSnapshot = await loadRuntimeStateSnapshot(bookDir);
    const {rules: bookRules} = await readBookRules(bookDir);
    const resolvedLanguage = book.language;
    const resolvedLengthSpec = input.lengthSpec ?? buildLengthSpec(input.wordCountOverride ?? book.chapterWordCount, resolvedLanguage, book);
    const creativeSubmission = await this.draftChapter(input);
    const creativeUsage = creativeSubmission.tokenUsage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const creative = {
      title: creativeSubmission.title,
      content: creativeSubmission.content,
      wordCount: countChapterLength(creativeSubmission.content, resolvedLengthSpec.countingMode),
    };

    // ── Phase 2: State settlement ──
    this.logInfo(resolvedLanguage, {
      zh: `阶段 2：状态结算（第${chapterNumber}章，${creative.wordCount}字）`,
      en: `Phase 2: state settlement for chapter ${chapterNumber} (${creative.wordCount} words)`,
    });
    const settleResult = await this.settle({
      book,
      bookDir,
      bookRules,
      language: resolvedLanguage,
      chapterNumber,
      title: creative.title,
      content: creative.content,
      chapterIntent: input.chapterIntent,
      contextPackage: input.contextPackage,
      validationFeedback: undefined,
      baselineSnapshot: runtimeSnapshot,
    });
    const settlement = settleResult.settlement;
    const settleUsage = settleResult.usage;
    const runtimeStateArtifacts = buildRuntimeStateArtifactsFromSnapshot({
      snapshot: runtimeSnapshot, delta: this.normalizeRuntimeStateDeltaChapter(settlement.runtimeStateDelta, chapterNumber),
      language: resolvedLanguage,
    });

    // ── Merge into WriteChapterOutput ──
    const tokenUsage: TokenUsage = {
      promptTokens: creativeUsage.promptTokens + settleUsage.promptTokens,
      completionTokens: creativeUsage.completionTokens + settleUsage.completionTokens,
      totalTokens: creativeUsage.totalTokens + settleUsage.totalTokens,
    };

    return {
      chapterNumber,
      title: creative.title,
      content: creative.content,
      wordCount: creative.wordCount,
      postSettlement: settlement.postSettlement,
      runtimeStateDelta: runtimeStateArtifacts.resolvedDelta,
      runtimeStateSnapshot: runtimeStateArtifacts.snapshot,
      updatedState: runtimeStateArtifacts.currentStateMarkdown,
      updatedHooks: runtimeStateArtifacts.hooksMarkdown,
      updatedChapterSummaries: runtimeStateArtifacts.chapterSummariesMarkdown,
      runtimeStateApplied: true,
      tokenUsage,
    };
  }

  async continueChapter(input: WriteChapterInput, draft: ChapterDraft, minimum: number, maximum: number): Promise<{
    content?: string; reason?: string; tokenUsage: TokenUsage;
  }> {
    const en = input.book.language === "en";
    const rules = await readBookRules(input.bookDir);
    const style = await this.readFileOrDefault(join(input.bookDir, "story/style_guide.md"));
    const response = await this.chat([
      { role: "system", content: buildWriterSystemPrompt(input.book, rules.rules, rules.body, style) },
      { role: "user", content: JSON.stringify({
        instruction: en
          ? "The chapter below is shorter than usual. Continue from its last line with new prose only if a consequential next event or an earned consequence fits here. Preserve chronology, prerequisites and the established manuscript. Never recap, repeat, or pad. Return only the new prose, or a single line STOP: followed by the reason for ending here."
          : "下方正文短于常规区间。如果接下来有值得在本章发生的事件或结果引发的变化，从最后一句接着写，只输出新增正文。遵守时间、前置条件和已发生事实，不复述、不补杂务。若这里确实应是章末，只输出一行 STOP: 加具体原因。",
        chapter: input.chapterNumber, title: draft.title, minimum, maximum,
        currentCount: countChapterLength(draft.content, input.lengthSpec!.countingMode),
        authorDirection: input.externalContext, plan: input.chapterMemo.body,
        references: input.contextPackage.selectedContext.filter(item => item.source !== "runtime/chapter_memo"),
        prose: draft.content,
      }) },
    ], { temperature: input.temperatureOverride });
    const answer = response.content.trim();
    const stop = /^STOP\s*[:：]\s*(.*)$/is.exec(answer);
    const content = stop ? undefined : parseChapterDraftText(answer).content;
    if (!stop && !content) throw Object.assign(new Error("Writer returned no continuation."), { code: "CHAPTER_CONTINUATION_EMPTY" });
    return { content, reason: stop?.[1]?.trim(), tokenUsage: response.usage };
  }

  /** Ask only for a title so a draft that omitted its heading keeps its prose unchanged. */
  private async titleUntitledDraft(
    content: string,
    language: "zh" | "en",
    externalContext?: string,
  ): Promise<{ readonly title: string; readonly usage: TokenUsage }> {
    const format = language === "en"
      ? "Reply with the chapter title only, without a chapter number or quotes."
      : "只回复章名本身，不带章节序号和引号。";
    const proseHeading = language === "en" ? "## Chapter prose" : "## 本章正文";
    const response = await runWorkerAgent(this.ctx.client, this.ctx.model, [
      { role: "system", content: `${chapterTitleGuidance(language)}\n\n${format}` },
      { role: "user", content: [this.buildChapterContextBlock(externalContext, language), `${proseHeading}\n${content}`].filter(Boolean).join("\n\n") },
    ], { temperature: 0.3, maxTokens: 64, signal: this.ctx.signal });
    const line = response.content.trim().split("\n")[0] ?? "";
    const title = cleanDraftTitle(readChapterHeading(line)?.title || line);
    return { title: title || (language === "en" ? "Untitled" : "无题"), usage: response.usage };
  }

  async settleChapterState(input: SettleChapterStateInput): Promise<WriteChapterOutput> {
    const runtimeSnapshot = input.baselineSnapshot ?? await (input.baselineChapter === undefined
        ? loadRuntimeStateSnapshot(input.bookDir)
        : loadRuntimeStateSnapshotAtChapter({
            bookDir: input.bookDir,
            chapterNumber: input.baselineChapter,
            language: input.book.language,
          }));

    const parsedBookRules = await readBookRules(input.bookDir);
    const bookRules = parsedBookRules.rules;
    const resolvedLanguage = input.book.language;

    const settleResult = await this.settle({
      book: input.book,
      bookDir: input.bookDir,
      bookRules,
      language: resolvedLanguage,
      chapterNumber: input.chapterNumber,
      title: input.title,
      content: input.content,
      chapterIntent: input.chapterIntent,
      contextPackage: input.contextPackage,
      validationFeedback: input.validationFeedback,
      baselineSnapshot: runtimeSnapshot,
      allowNewHooks: input.allowNewHooks,
    });
    const settlement = settleResult.settlement;
    const runtimeStateArtifacts = buildRuntimeStateArtifactsFromSnapshot({
      snapshot: runtimeSnapshot, delta: this.normalizeRuntimeStateDeltaChapter(settlement.runtimeStateDelta, input.chapterNumber),
      language: resolvedLanguage, allowReapply: input.allowReapply, allowNewHooks: input.allowNewHooks,
    });

    return {
      chapterNumber: input.chapterNumber,
      title: input.title,
      content: input.content,
      wordCount: countChapterLength(
        input.content,
        resolvedLanguage === "en" ? "en_words" : "zh_chars",
      ),
      postSettlement: settlement.postSettlement,
      runtimeStateDelta: runtimeStateArtifacts.resolvedDelta,
      runtimeStateSnapshot: runtimeStateArtifacts.snapshot,
      updatedState: runtimeStateArtifacts.currentStateMarkdown,
      updatedHooks: runtimeStateArtifacts.hooksMarkdown,
      updatedChapterSummaries: runtimeStateArtifacts.chapterSummariesMarkdown,
      runtimeStateApplied: true,
      tokenUsage: settleResult.usage,
    };
  }

  private async settle(params: {
    readonly book: BookConfig;
    readonly bookDir: string;
    readonly bookRules: BookRules | null;
    readonly language: "zh" | "en";
    readonly chapterNumber: number;
    readonly title: string;
    readonly content: string;
    readonly chapterIntent: string;
    readonly contextPackage: ContextPackage;
    readonly validationFeedback?: string;
    readonly baselineSnapshot: RuntimeStateSnapshot;
    readonly allowNewHooks?: boolean;
  }): Promise<{
    settlement: {
      readonly postSettlement: string;
      readonly runtimeStateDelta: RuntimeStateDelta;
      readonly updatedState: string;
      readonly updatedHooks: string;
    };
    usage: TokenUsage;
  }> {
    const resolvedLang = params.language;
    this.logInfo(resolvedLang, {
      zh: `阶段 2：把第${params.chapterNumber}章事实投影到运行时状态`,
      en: `Phase 2: projecting chapter ${params.chapterNumber} facts into runtime state`,
    });
    const systemPrompt = buildSettlerSystemPrompt(params.book, params.bookRules, resolvedLang);
    const governedControlBlock = this.buildSettlerGovernedControlBlock(
      params.chapterIntent,
      params.contextPackage,
      resolvedLang,
    );
    const userPrompt = buildSettlerUserPrompt({
      chapterNumber: params.chapterNumber,
      title: params.title,
      content: params.content,
      governedControlBlock,
      validationFeedback: params.validationFeedback,
      language: resolvedLang,
    }) + `\n\n## Settlement baseline\nApply the delta to this exact baseline. Existing hook operations may name only its hook IDs. Later projections in retrieved context are references, not the baseline to be mutated.\n${JSON.stringify({ chapter: params.baselineSnapshot.manifest.lastAppliedChapter, currentState: params.baselineSnapshot.currentState, hooks: params.baselineSnapshot.hooks, allowNewHooks: params.allowNewHooks ?? true })}`;
    const knownHookIds = new Set(params.baselineSnapshot.hooks.hooks.map((hook) => hook.hookId));
    const { result, usage } = await this.submitStructured(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
        { role: "system", content: resolvedLang === "en"
          ? "Submit the incremental fact and hook delta grounded in this chapter. Use only hook IDs in the supplied baseline. The chapter number is assigned by the host."
          : "提交本章正文有依据的增量事实与伏笔变更。只能使用基线中已有的伏笔 ID；章节号由宿主填写。" },
      ],
      {
        name: "submit_runtime_state_delta",
        label: resolvedLang === "en" ? "Submit runtime state delta" : "提交运行时状态变更",
        description: resolvedLang === "en"
          ? "Submit only chapter-grounded incremental state changes. The host owns the chapter number."
          : "只提交正文有证据的增量状态变更；章节号由宿主持有。",
        parameters: createSettlementToolSchema(params.allowNewHooks),
        normalize: normalizeSettlementSubmission,
        validate: (value) => validateSettlementHookIds(value, knownHookIds),
      },
      // Settlement runs under the writer but reads the state method, not the prose craft.
      { temperature: 0.3, maxTokens: Math.min(16384, this.ctx.client.defaults.maxTokens), skillAudience: "settler" },
    );
    const runtimeStateDelta = RuntimeStateDeltaSchema.parse({
      chapter: params.chapterNumber,
      factOps: result.factOps,
      hookOps: result.hookOps,
      newHookCandidates: result.newHookCandidates,
      chapterSummary: { ...result.chapterSummary, chapter: params.chapterNumber },
    });

    return {
      settlement: {
        postSettlement: result.postSettlement,
        runtimeStateDelta,
        updatedState: "",
        updatedHooks: "",
      },
      usage,
    };
  }
  async saveChapter(
    bookDir: string,
    output: WriteChapterOutput,
    language: "zh" | "en" = "zh",
    chapterIndex?: ReadonlyArray<ChapterMeta>,
    additionalWrites: readonly AtomicFileWrite[] = [],
    commit: typeof commitAtomicFileSet = commitAtomicFileSet,
  ): Promise<void> {
    const chaptersDir = join(bookDir, "chapters");
    await mkdir(chaptersDir, { recursive: true });

    const paddedNum = String(output.chapterNumber).padStart(4, "0");
    const filename = `${paddedNum}_${this.sanitizeFilename(output.title)}.md`;
    let existingChapterFiles: string[] = [];
    try {
      existingChapterFiles = await readdir(chaptersDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const supersededChapterFiles = existingChapterFiles
      .filter((file) => file.startsWith(`${paddedNum}_`) && file.endsWith(".md") && file !== filename);

    const chapterContent = renderChapterDocument(output.chapterNumber,output.title,output.content,language);
    const runtimeStateArtifacts = await this.resolveRuntimeStateArtifactsForOutput(
      bookDir,
      output,
      language,
    );
    const writes: AtomicFileWrite[] = [
      {relativePath: join("chapters", filename), content: chapterContent},
      ...runtimeProjectionWrites("story", runtimeStateArtifacts),
      ...runtimeProjectionWrites(join("story","snapshots",String(output.chapterNumber)), runtimeStateArtifacts),
      ...additionalWrites,
    ];
    if (chapterIndex) {
      writes.push({
        relativePath: join("chapters", "index.json"),
        content: `${JSON.stringify(chapterIndex, null, 2)}\n`,
      });
    }

    await commit({
      rootDir: bookDir,
      writes,
      deletes: supersededChapterFiles.map((file) => join("chapters", file)),
    });
  }

  private buildGovernedUserPrompt(params: {
    readonly chapterNumber: number;
    readonly chapterMemo: ChapterMemo;
    readonly contextPackage: ContextPackage;
    readonly externalContext?: string;
    readonly planCorrection?: string;
    readonly previousChapter?: string;
    readonly lengthSpec: LengthSpec;
    readonly language?: "zh" | "en";
    readonly autonomous?: boolean;
  }): string {
    const language = params.language ?? "zh";
    const isEn = language === "en";
    // The shared context package is the planner's and auditor's ledger. The
    // writer gets its own view: no duplicate memo or style guide, no superseded
    // facts or far-future plans, rendered as plain notes instead of evidence records.
    const view = selectWriterContext(params.contextPackage.selectedContext, {
      chapterNumber: params.chapterNumber,
      memo: params.chapterMemo,
    });
    // The user's steering docs (author_intent = long-term direction, current_focus =
    // short-term focus) land as a prominent, binding block near the top.
    const direction = view.direction
      .filter((entry) => entry.excerpt?.trim())
      .map((entry) => {
        const longTerm = entry.source === "story/author_intent.md";
        const label = isEn
          ? (longTerm ? "Author intent (long-term)" : "Current focus (near-term)")
          : (longTerm ? "作者意图（长期）" : "当前焦点（近期）");
        return `### ${label}\n${entry.excerpt!.trim()}`;
      })
      .join("\n\n");
    const reference = renderWriterContext(view, language);
    const previousTail = previousChapterTail(params.previousChapter);
    const memo = renderMemoAsNarrativeBlock(params.chapterMemo, language);
    const continuity = [
      reference,
      memo.notes && `### ${isEn ? "Continuity notes (check only)" : "章纲备注（只核对）"}\n${memo.notes}`,
    ].filter(Boolean).join("\n\n");
    const lengthRequirementBlock = this.buildLengthRequirementBlock(params.lengthSpec, language);

    if (isEn) {
      return [
        `Write chapter ${params.chapterNumber}.`,
        params.autonomous ? "## Proposed story\n" + memo.task : `## Current chapter plan\nWrite these scenes and payoffs in this chapter. Author direction and established facts govern how to write them. Events assigned to other chapters may inform foreshadowing only. Do not skip the opening or begin after a required event as if it had already happened.\n\n${memo.task}`,
        params.planCorrection ? `## Plan check feedback to address in the rewrite\n${params.planCorrection}` : "",
        this.buildChapterContextBlock(params.externalContext, language),
        direction ? `## User direction (overrides model defaults — must follow)\n${direction}` : "",
        continuity
          ? `## Continuity reference — constraints, not coverage\nKeep these facts true and obey their limits, but do not reveal them just because they are supplied. Mention a background fact or figure only when a character needs it now, the reader needs it to understand the current stakes, or the author expressly asks for it here.\n\n${continuity}`
          : "",
        previousTail
          ? `## End of the previous chapter\nThis chapter continues from here. Pick up its time, place and whatever the characters were in the middle of. It is already written; do not retell it.\n\n${previousTail}`
          : "",
        params.autonomous ? "Start where the story becomes consequential. Dramatize the choice and result that change the protagonist’s position. Move on when the consequences are clear, and let the story set the ending." : `How to use the memo:
- Unless the author has chosen a different opening, start the prose when the memo's first event happens. If that beat combines preparation and a decisive action or discovery, open on the decisive moment or its immediate reaction and fold the preparation into the scene afterward.
- Scenes marked "play out" are written as scenes happening now, with people talking and acting, and take most of the chapter. Lines marked "pass over" are told in a sentence or two.
- Give the most room to the moment that decides the chapter's goal. Once the reader knows the stakes and the character can act, show the attempt and its first visible result. Bring in background or explanation later if it affects what someone does next. Combine routine steps. If an earlier attempt or failure is already clear, bring its evidence back alongside the new result without replaying it. End on a reaction, changed action, or new pressure that follows from the result.
- The memo is a list of events, not a paragraph plan: do not write one paragraph per item. Give each moment the room its weight deserves.`,
        `${lengthRequirementBlock}
- Output the chapter directly: the first line is "Chapter ${params.chapterNumber}: Title", then a blank line, then the prose. Add no commentary, preamble or notes.`,
      ].filter(Boolean).join("\n\n");
    }

    return [
      `请写第${params.chapterNumber}章。`,
      params.autonomous ? "## 候选故事走向\n" + memo.task : `## 本章正文任务\n按本章章纲写开场、场次和当章结果，写法须符合作者设定和已发生的事实。其他章节的情节只用于了解因果和埋伏笔，不提前兑现。不要跳过必写事件，从它已经发生之后起笔。\n\n${memo.task}`,
      params.planCorrection ? `## 重写须解决的章纲偏差\n${params.planCorrection}` : "",
      this.buildChapterContextBlock(params.externalContext, language),
      direction ? `## 用户方向（优先于模型默认，必须遵循）\n${direction}` : "",
      continuity
        ? `## 连续性备查｜不是正文清单\n这些事实不能写错，限制不能突破，但给了资料不等于本章要交代。人物眼下用得上、读者不看就不明白眼前的利害，或作者明确要求此处交代，再写相关数字或背景。\n\n${continuity}`
        : "",
      previousTail
        ? `## 上一章结尾\n本章从这里接着往下写：时间、地点和人物手上的事要接得上。这段已经写过，不要复述。\n\n${previousTail}`
        : "",
      params.autonomous ? "从真正改变局面的动作起笔，写到主角作出选择并取得可感知的结果。普通事务可以略过，章尾随故事自然收束。" : `章纲怎么用：
- 作者未另行指定开场时，正文从章策的首场第一拍起笔。如果这一拍包含准备和关键动作或发现，开篇直接落在关键动作发生或人物当场反应的那一刻，前置步骤随后按需补叙。
- 标「展开」的场次写成当场发生的戏，人物来回说话、做事，占掉全章大部分篇幅；标「带过」的一两句交代完就走。
- 把最多笔墨给决定章目标的那一幕。读者明白利害、人物能够动手，就直接写这次尝试和第一个看得见的结果。只在影响下一步行动时补背景或解释。合并例行步骤。前文已经写清的尝试或失败，在新结果出来时拿旧证据对照，别再完整演一遍。章尾落在结果带来的反应、行动变化或新的压力上。
- 章纲是事件清单，不是分段提纲：不要一条写一段，按场面的轻重自己分配篇幅和分段。`,
      `${lengthRequirementBlock}
- 直接输出本章：第一行写“第${params.chapterNumber}章 标题”，空一行后写正文；不要输出任何说明、前言或备注。`,
    ].filter(Boolean).join("\n\n");
  }

  private buildChapterContextBlock(externalContext: string | undefined, language: "zh" | "en"): string {
    const trimmed = externalContext?.trim();
    if (!trimmed) return "";
    // In a hosted session the instruction is the coordinator's elaboration of
    // the author's request. Voice it adds on its own must not outrank the Work's
    // current style direction; the author's own words still do.
    const authorRequest = currentExecutionAuthorRequest()?.trim();
    const delegated = Boolean(authorRequest) && authorRequest !== trimmed;
    if (language === "en") {
      return `## Per-chapter instruction (highest priority)
${trimmed}

${delegated
    ? "This is the direct instruction for the current chapter, relayed from the author's request (authorRequest). If it specifies a chapter title, use that title exactly. Keep continuity, but do not replace this instruction with the outline fallback. Statements about voice or style count only where the author's own request makes them; otherwise the voice follows the current user direction and style guide below."
    : "Obey this direct instruction for the current chapter. If it specifies a chapter title, use that title exactly. Keep continuity, but do not replace this instruction with the outline fallback."}`;
    }
    return `## 本章指令（最高优先级）
${trimmed}

${delegated
    ? "这是本章的直接指令，由宿主根据用户原话（authorRequest）转述。若其中指定章节标题，标题必须原样使用。保持连续性，但不要用卷纲兜底替换这条指令。其中关于文风、口吻的说法，用户原话里也提了才算数；原话没提文风时，文风以下方「用户方向」和文风指南的现行约定为准。"
    : "这是用户对当前章节的直接指令。若其中指定章节标题，标题必须原样使用。保持连续性，但不要用卷纲兜底替换这条指令。"}`;
  }

  private buildSettlerGovernedControlBlock(
    chapterIntent: string,
    contextPackage: ContextPackage,
    language: "zh" | "en",
  ): string {
    const selectedContext = renderNarrativeSelectedContext(contextPackage.selectedContext, language)
      .replace(/^### /gm, "- ");

    if (language === "en") {
      return `\n## Chapter Control Inputs
${chapterIntent}

### Selected Context
${selectedContext || "- none"}\n`;
    }

    return `\n## 本章控制输入
${chapterIntent}

### 已选上下文
${selectedContext || "- none"}\n`;
  }

  private buildLengthRequirementBlock(lengthSpec: LengthSpec, language: "zh" | "en"): string {
    const bounds=[
      ...(lengthSpec.minChapterLength!==undefined?[`Minimum: ${lengthSpec.minChapterLength}`]:[]),
      ...(lengthSpec.maxChapterLength!==undefined?[`Maximum: ${lengthSpec.maxChapterLength}`]:[]),
    ];
    if (language === "en") {
      return `Requirements:
- User target length: ${lengthSpec.target} words
- ${bounds.join("; ") || "No additional hard range specified."} (words)
- Keep the scene complete; do not pad or cut mechanically`;
    }

    return `要求：
- 用户目标字数：${lengthSpec.target}字
- ${bounds.join("; ") || "未指定额外硬性范围"}；中文按正文非空白字符计数，含标点，不含标题
- 保持场景完整，不要机械注水或裁切`;
  }

  private async readFileOrDefault(path: string): Promise<string> {
    try {
      return await readFile(path, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  private normalizeRuntimeStateDeltaChapter(
    delta: RuntimeStateDelta,
    authoritativeChapterNumber: number,
  ): RuntimeStateDelta {
    const hookOps = delta.hookOps ?? {
      upsert: [],
      mention: [],
      resolve: [],
      defer: [],
    };
    let changed = delta.chapter !== authoritativeChapterNumber;
    const normalizedUpserts = hookOps.upsert.map((hook) => {
      const startChapter = Math.min(hook.startChapter, authoritativeChapterNumber);
      const lastAdvancedChapter = Math.min(hook.lastAdvancedChapter, authoritativeChapterNumber);
      if (startChapter !== hook.startChapter || lastAdvancedChapter !== hook.lastAdvancedChapter) {
        changed = true;
      }
      if (startChapter === hook.startChapter && lastAdvancedChapter === hook.lastAdvancedChapter) {
        return hook;
      }
      return {
        ...hook,
        startChapter,
        lastAdvancedChapter,
      };
    });

    if (delta.chapterSummary?.chapter !== undefined && delta.chapterSummary.chapter !== authoritativeChapterNumber) {
      changed = true;
    }
    if (!changed) {
      return delta;
    }

    return {
      ...delta,
      chapter: authoritativeChapterNumber,
      hookOps: {
        ...hookOps,
        upsert: normalizedUpserts,
      },
      chapterSummary: delta.chapterSummary
        ? {
            ...delta.chapterSummary,
            chapter: authoritativeChapterNumber,
          }
        : undefined,
    };
  }

  private async resolveRuntimeStateArtifactsForOutput(
    bookDir: string,
    output: WriteChapterOutput,
    language: "zh" | "en",
  ): Promise<RuntimeStateArtifacts> {
    const safeDelta = this.normalizeRuntimeStateDeltaChapter(
      output.runtimeStateDelta,
      output.chapterNumber,
    );
    if (
      safeDelta === output.runtimeStateDelta
      && output.runtimeStateSnapshot
      && output.updatedChapterSummaries
      && output.updatedState
      && output.updatedHooks
    ) {
      return {
        snapshot: output.runtimeStateSnapshot,
        resolvedDelta: safeDelta,
        currentStateMarkdown: output.updatedState,
        hooksMarkdown: output.updatedHooks,
        chapterSummariesMarkdown: output.updatedChapterSummaries,
      };
    }

    return buildRuntimeStateArtifacts({
      bookDir,
      delta: safeDelta,
      language,
    });
  }

  private sanitizeFilename(title: string): string {
    return title
      .replace(/[/\\?%*:|"<>]/g, "")
      .replace(/\s+/g, "_")
      .slice(0, 50);
  }
}

/** Split a plain-text draft into its numbered heading title and prose; title is absent when the draft has no heading. */
export function parseChapterDraftText(text: string): { readonly title?: string; readonly content: string } {
  const unfenced = stripLeadingThinkBlock(text).replace(/\r\n?/g, "\n").trim().replace(/^```[^\n]*\n([\s\S]*?)\n?```$/u, "$1");
  const lines = unfenced.split("\n");
  const headingOf = (line: string) => readChapterHeading(line.trim().replace(/^\*\*(.+)\*\*$/u, "$1"));
  let start = lines.findIndex((line) => line.trim().length > 0);
  if (start < 0) return { content: "" };
  if (!headingOf(lines[start]!) && /[:：]$/u.test(lines[start]!.trim())) {
    const next = lines.findIndex((line, index) => index > start && line.trim().length > 0);
    if (next >= 0 && headingOf(lines[next]!)) start = next;
  }
  const heading = headingOf(lines[start]!);
  const content = (heading ? lines.slice(start + 1) : lines.slice(start)).join("\n").trim();
  const title = heading ? cleanDraftTitle(heading.title) : "";
  return title ? { title, content } : { content };
}

function cleanDraftTitle(title: string): string {
  return title.trim().replace(/^[《「“"']+|[》」”"']+$/gu, "").trim();
}

