import { beginChapterSteps, chapterStep, previousChapterRequest, withChapterSteps } from "./chapter-steps.js";
import { FOCUSED_REPAIR_SHARE, PUBLICATION_REVIEW_VERSION, substantialChapterEdit, chapterReviewBaseline, editorialRepairRanges, produceAutonomousChapter, publicationChecks, publicationIssueRank } from "./autonomous-chapter.js";
import { productionPlanPath, productionStateHash, readProductionPlan, type ProductionPlan } from "./production-plan.js";
import {withWorkMutationScope} from "../utils/work-mutation-scope.js";
import {resolveChapterLengthRequest} from '../agents/chapter-length-request.js';
import {currentExecutionAuthorRequest, recordExecutionEvidence, withChapterDraftEvidence, withoutExecutionAuthorRequest} from '../harness/execution-evidence.js';
import {chapterRevisionCandidate, editorialState, type EditorialState, pendingChapterCandidate, writingCheckpoint, removeChapterCandidate} from './chapter-revision-candidate.js';
import { AsyncLocalStorage } from "node:async_hooks";
import {readPinnedParentCanon} from "../harness/parent-canon.js";
import {renderChapterDocument,chapterDocumentBody} from '../utils/chapter-document.js';
import {changedSourceRegion} from '../utils/source-text.js';
import {chapterReviewContentHash} from '../utils/chapter-review-hash.js';
import {chapterRevisionIssues, preserveUnselectedChapterRevisionIssues} from './chapter-revision-selection.js';
import {createBuiltInWorkProfileRegistry} from "../harness/builtin-profiles.js";
import type { LLMClient, OnStreamProgress } from "../llm/provider.js";
import { createLLMClient, withLLMModel } from "../llm/provider.js";
import { DEFAULT_READER_SIMULATOR_MODEL_OVERRIDE, resolveAgentModelOverride, withAgentReasoningEffort } from "../llm/model-override.js";
import type { Logger } from "../utils/logger.js";
import type { BookConfig, FanficMode } from "../models/book.js";
import type { ChapterMeta } from "../models/chapter.js";
import type { NotifyChannel, LLMConfig, AgentLLMOverride } from "../models/project.js";
import { ArchitectAgent, type ArchitectOutput } from "../agents/architect.js";
import { PlannerAgent, type PlanChapterOutput } from "../agents/planner.js";
import { ComposerAgent, type ComposeChapterOutput } from "../agents/composer.js";
import { WriterAgent, type WriteChapterInput, type WriteChapterOutput } from "../agents/writer.js";
import { readBookRules } from "../agents/rules-reader.js";
import { loadPlanningSeedMaterials } from "../utils/planning-materials.js";
import { productionAuthority } from "../utils/production-authority.js";
import { PROCEDURE_DISPLACES_SCENE, CHAPTER_LENGTH_FIT, CHAPTER_PLAN_DEVIATION, CHAPTER_STRUCTURE_ISSUE, ContinuityAuditor, DIALOGUE_REPLY, type PublicationReview } from "../agents/continuity.js";
import { ChapterPlanReviewerAgent } from "../agents/chapter-plan-reviewer.js";
import { mergeReaderIssues, readerAdvice, readerCheckpoint, readerPath, readReaderHistory, type SerialReading } from "./serial-reader.js";
import { ReaderSimulatorAgent } from "../agents/reader-simulator.js";
import { SourceLocatorAgent } from "../agents/source-locator.js";
import { ReviserAgent, DEFAULT_REVISE_MODE, type ReviseMode } from "../agents/reviser.js";
import { StateValidatorAgent, withStateProjectionContext, type ValidationResult } from "../agents/state-validator.js";
import { RadarAgent } from "../agents/radar.js";
import type { RadarSource } from "../agents/radar-source.js";
import { StateManager } from "../state/manager.js";
import { archiveChapterVersion, readChapterUserBrief } from "../state/chapter-workspace.js";
import { dispatchNotification, dispatchWebhookEvent } from "../notify/dispatcher.js";
import type { WebhookEvent } from "../notify/webhook.js";
import type { AgentContext } from "../agents/base.js";
import type { AuditResult } from "../agents/continuity.js";
import type { Observation } from "../models/observation.js";
import type { TextEditRange } from "../utils/text-range-edits.js";
import type { RadarResult } from "../agents/radar.js";
import type { LengthSpec, LengthTelemetry } from "../models/length-governance.js";
import type { ChapterMemo, ChapterTrace, ContextPackage } from "../models/input-governance.js";
import type { ContextCompressionCallback } from "../models/context-compression.js";
import { assertChapterLength, buildLengthSpec, chapterLengthDelivery, countChapterLength, formatLengthCount, resolveLengthCountingMode, type LengthLanguage } from "../utils/length-metrics.js";
import { assessMemoDensity } from "../utils/memo-density.js";
import { proseLintObservations } from "../utils/prose-lint.js";
import {
  readCharacterContext,
  readRoleCards,
  readStoryFrame,
  readVolumeMap,
} from "../utils/outline-paths.js";
import {
  createInitialRuntimeState,
  loadRuntimeStateSnapshot,
  loadRuntimeStateSnapshotAtChapter,
} from "../state/runtime-state-store.js";
import {
  renderChapterSummariesProjection,
  renderCurrentStateProjection,
  renderHooksProjection,
} from "../state/state-projections.js";
import { cp, readFile, readdir, writeFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { reconcileChapterStateAfterReview, unresolvedStateObservation } from "./chapter-state-recovery.js";
import { persistChapterArtifacts } from "./chapter-persistence.js";
import { createWorkManifest, loadWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { WorkManifestSchema, type WorkManifest } from "../harness/contracts.js";
import { syncWorkSourceArtifacts, captureWorkSourceState, changedWorkSourcePaths } from "../harness/source-sync.js";
import { chapterEditFinding, isLockedOpeningProseAdvice, isPublicationBlockingProse, reviewChapterDraft, routeChapterReviewFinding, selectChapterCleanupTargets, selectStructuralReviewIssues } from "./chapter-review.js";
import { readChapterHeading } from "../utils/chapter-splitter.js";
import { openingBody } from "../utils/chapter-opening.js";
import type { ChapterProductionStage, ChapterProductionStageStatus } from "./chapter-production-progress.js";
import { firstPendingChapterProjection, projectionRecovery, replayChapterProjections } from "./chapter-projection-replay.js";
import { preserveCanonicalRuntimeState, validateChapterTruthPersistence } from "./chapter-truth-validation.js";
import { loadPersistedPlan, relativeToBookDir, savePersistedPlan } from "./persisted-governed-plan.js";
import { selectBookReferenceContext } from "../references/reference-context.js";
import type { ActivatedSkillGuidance } from "../agent/skill-tool.js";
import { createSkillRegistry, loadAvailableAgentSkills, mergeActivatedSkillGuidance, resolveWorkSkillActivations } from "../skills/index.js";
import { commitAtomicFileSet, recoverAtomicFileSets } from "../utils/atomic-file-set.js";
import { compileStyleGuide } from "../agents/style-guide.js";
import { readAuthorVoiceSamples } from "../utils/writer-context.js";
import { compileImportSource, renderCompleteImportSource } from "../agents/import-context.js";
import { queuePhoneSync } from "../publish/phone-sync.js";

const PROSE_CLEANUP_SKILL_ID = "novel-live-writing";

/** The digest only changes a candidate when these samples are actually injected for this Work. */
async function activeAuthorVoiceDigest(projectRoot: string, workId: string): Promise<string | undefined> {
  const work = await loadWorkManifest(projectRoot, workId).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!work || work.profileId !== "longform-novel" || !work.language.toLowerCase().startsWith("zh")) return undefined;
  return (await readAuthorVoiceSamples(projectRoot, workId))?.digest;
}

/** Unknown directions keep the prose and trigger new planning. Only an explicit
 * restart of this chapter can skip the pending manuscript. */
function chapterRequestMode(request: string, chapter: number): "restart" | "continue" | "update" {
  if (!request) return "continue";
  const command = request.replace(/[。！!.]+$/u, "").trim();
  const restart = command.match(/^(?:请)?(?:重新生成|重新写|重写|从头写|regenerate|rewrite|restart)\s*([^，,。！!\n]*)(?:[，,。！!\n]|$)/iu);
  const target = restart?.[1]?.trim().replace(/^the |^this /iu, "");
  const restartedChapter = target && readChapterHeading(target);
  if (target !== undefined && (!target || /^(?:这章|这一章|本章|下一章|chapter)$/iu.test(target)
    || (restartedChapter && restartedChapter.number === chapter && !restartedChapter.title))) return "restart";
  const continuation = /^(?:请)?(?:继续|接着|续写|往下)?(?:写|生成|创作)?(?:这章|这一章|本章|下一章)?$|^(?:continue|write next chapter)$/iu;
  if (continuation.test(command)) return "continue";
  const numbered = readChapterHeading(command.replace(/^(?:继续|接着)?写/u, ""));
  return numbered?.number === chapter && !numbered.title ? "continue" : "update";
}

function mergeTargetRanges(ranges: readonly TextEditRange[]): TextEditRange[] {
  const merged: TextEditRange[] = [];
  for (const range of [...ranges].sort((left, right) => left.startLine - right.startLine)) {
    const previous = merged.at(-1);
    if (previous && range.startLine <= previous.endLine) previous.endLine = Math.max(previous.endLine, range.endLine);
    else merged.push({ ...range });
  }
  return merged;
}

function mergeChapterRevisionInstructions(
  persistedBrief: string,
  currentInstruction?: string,
): string | undefined {
  const persisted = persistedBrief.trim();
  const current = currentInstruction?.trim() ?? "";
  if (!persisted) return current || undefined;
  if (!current || current === persisted) return persisted;
  return [
    "## Persisted chapter brief",
    persisted,
    "",
    "## Current revision instruction",
    current,
  ].join("\n");
}

function configuredAttemptLimit(value: number | undefined, fallback: number, maximum: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.min(maximum, Math.max(0, Math.floor(value)));
}


export function buildSpinoffFoundationContext(
  parentCanon: string,
  direction: string | undefined,
  language: "zh" | "en",
): string {
  const dir = direction?.trim();
  if (language === "en") {
    return [
      "## This is a SIDE-STORY (番外)",
      dir ? `\n## Side-story direction\n${dir}` : "",
      `\n## Parent canon\n${parentCanon}`,
    ].filter(Boolean).join("\n");
  }
  return [
    "## 这是一部番外",
    dir ? `\n## 番外方向\n${dir}` : "",
    `\n## 正传正典\n${parentCanon}`,
  ].filter(Boolean).join("\n");
}

export function buildImportFoundationSource(
  chapters: ReadonlyArray<{ readonly title: string; readonly content: string }>,
  language: LengthLanguage,
): string {
  return renderCompleteImportSource(chapters, language);
}

export interface PipelineConfig {
  readonly client: LLMClient;
  readonly model: string;
  readonly projectRoot: string;
  readonly defaultLLMConfig?: LLMConfig;
  readonly notifyChannels?: ReadonlyArray<NotifyChannel>;
  readonly radarSources?: ReadonlyArray<RadarSource>;
  readonly externalContext?: string;
  readonly modelOverrides?: Record<string, string | AgentLLMOverride>;
  readonly logger?: Logger;
  readonly onStreamProgress?: OnStreamProgress;
  readonly onContextCompression?: ContextCompressionCallback;
  readonly chapterQualityLimits?: {
    readonly maxReplans?: number;
  };
}

export interface TokenUsageSummary {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface ChapterContextTraceSummary {
  readonly tracePath: string;
  readonly selectedSources: ReadonlyArray<string>;
  readonly protectedSources: ReadonlyArray<string>;
  readonly compressibleSources: ReadonlyArray<string>;
  readonly tokenBudget: ChapterTrace["tokenBudget"];
  readonly retrieval?: ChapterTrace["retrieval"];
  readonly compression?: ChapterTrace["compression"];
}

export interface ChapterPipelineResult {
  readonly workCompleted?: boolean;
  readonly pendingStateProjection?: ChapterMeta["pendingStateProjection"];
  readonly delivery?: ReturnType<typeof chapterLengthDelivery>;
  readonly chapterNumber: number;
  readonly title: string;
  readonly wordCount: number;
  readonly review: AuditResult;
  readonly revisionApplied?: boolean;
  readonly lengthTelemetry?: LengthTelemetry;
  readonly tokenUsage?: TokenUsageSummary;
  readonly contextTrace?: ChapterContextTraceSummary;
}


interface RebuiltChapterState extends ChapterPipelineResult {
  readonly rebuiltChapters: readonly number[];
  readonly reusedChapters: readonly number[];
}

export interface WriteChaptersOptions {
  readonly startChapterNumber?: number;
  readonly wordCount?: number;
  readonly temperatureOverride?: number;
  readonly externalContext?: string;
  /** Seed chapter one with an independently approved opening. */
  readonly approvedOpening?: string;
  readonly onStage?: (chapterNumber: number, stage: ChapterProductionStage, status: ChapterProductionStageStatus) => void;
  readonly onChapterComplete?: (
    result: ChapterPipelineResult,
    completedCount: number,
    requestedCount: number,
  ) => void;
}

export interface ReviseResult {
  readonly candidateOnly?: boolean;
  readonly editPermission?: import('../agents/reviser.js').ReviseOutput['editPermission'];
  readonly reviewedContentHash?: string;
  readonly changedRegion?:ReturnType<typeof changedSourceRegion>;
  readonly delivery?: ReturnType<typeof chapterLengthDelivery>;
  readonly chapterNumber: number;
  readonly wordCount: number;
  readonly changed: boolean;
  readonly observations: ReadonlyArray<Observation>;
  readonly lengthTelemetry?: LengthTelemetry;
  /** Standalone reader pass only: the reader simulator's own summary. */
  readonly readerSummary?: string;
}

export interface ImportChaptersInput {
  readonly continuationInstruction?: string;
  readonly bookId: string;
  readonly chapters: ReadonlyArray<{ readonly title: string; readonly content: string }>;
  readonly resumeFrom?: number;
  /** "continuation" (default) = pick up where the text left off, no new spacetime.
   *  "series" = shared universe but independent new story, requires new spacetime. */
  readonly importMode?: "continuation" | "series";
}

export interface ImportChaptersResult {
  readonly bookId: string;
  readonly importedCount: number;
  readonly totalWords: number;
  readonly nextChapter: number;
}

export interface InitBookOptions {
  readonly externalContext?: string;
  readonly authorIntent?: string;
  readonly currentFocus?: string;
}

export class PipelineRunner {
  private readonly state: StateManager;
  private readonly config: PipelineConfig;
  private readonly agentClients = new Map<string, LLMClient>();
  private readonly chapterLengthRequests = new Map<string, Promise<LengthSpec>>();
  private readonly operationContext = new AsyncLocalStorage<{
    readonly signal?: AbortSignal;
    readonly activatedSkills?: ReadonlyArray<ActivatedSkillGuidance>;
    readonly workerSkills?: (agent: string) => ReadonlyArray<ActivatedSkillGuidance>;
  }>();

  constructor(config: PipelineConfig) {
    this.config = config;
    this.state = new StateManager(config.projectRoot);
  }

  async runWithAbortSignal<T>(
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    return this.runWithAgentContext({ signal }, task);
  }

  async runWithAgentContext<T>(
    context: {
      readonly signal?: AbortSignal;
      readonly activatedSkills?: ReadonlyArray<ActivatedSkillGuidance>;
      readonly workerSkills?: (agent: string) => ReadonlyArray<ActivatedSkillGuidance>;
    },
    task: () => Promise<T>,
  ): Promise<T> {
    const current = this.operationContext.getStore();
    const merged = {
      signal: context.signal ?? current?.signal,
      activatedSkills: context.activatedSkills ?? current?.activatedSkills,
      workerSkills: context.workerSkills ?? current?.workerSkills,
    };
    merged.signal?.throwIfAborted();
    return this.operationContext.run(merged, async () => {
      merged.signal?.throwIfAborted();
      return task();
    });
  }

  private currentAbortSignal(): AbortSignal | undefined {
    return this.operationContext.getStore()?.signal;
  }

  private currentActivatedSkills(agent: string): ReadonlyArray<ActivatedSkillGuidance> | undefined {
    const context = this.operationContext.getStore();
    const selected = context?.workerSkills?.(agent) ?? [];
    return mergeActivatedSkillGuidance(selected, context?.activatedSkills ?? []);
  }

  private throwIfOperationAborted(): void {
    this.currentAbortSignal()?.throwIfAborted();
  }

  private localize(language: LengthLanguage, messages: { zh: string; en: string }): string {
    return language === "en" ? messages.en : messages.zh;
  }

  private async resolveBookLanguage(
    book: Pick<BookConfig, "genre" | "language">,
  ): Promise<LengthLanguage> {
    if (book.language) {
      return book.language;
    }

    return book.language;
  }

  private async resolveBookLanguageById(bookId: string): Promise<LengthLanguage> {
    const book = await this.state.loadBookConfig(bookId);
    return this.resolveBookLanguage(book);
  }

  private async chapterLengthSpec(book:BookConfig,chapterNumber:number,fallback:LengthSpec):Promise<LengthSpec>{
    const authorRequest=currentExecutionAuthorRequest();
    if(!authorRequest?.trim())return fallback;
    const key=JSON.stringify([book.id,chapterNumber,authorRequest,fallback]);
    let pending=this.chapterLengthRequests.get(key);
    if(!pending){
      pending=resolveChapterLengthRequest(this.agentCtxFor('writer',book.id),{authorRequest,workTitle:book.title,chapterNumber,fallback});
      this.chapterLengthRequests.set(key,pending);
      pending.catch(()=>this.chapterLengthRequests.delete(key));
    }
    return pending;
  }

  private languageFromLengthSpec(lengthSpec: Pick<LengthSpec, "countingMode">): LengthLanguage {
    return lengthSpec.countingMode === "en_words" ? "en" : "zh";
  }

  private logStage(language: LengthLanguage, message: { zh: string; en: string }): void {
    this.config.logger?.info(
      `${this.localize(language, { zh: "阶段：", en: "Stage: " })}${this.localize(language, message)}`,
    );
  }

  private logInfo(language: LengthLanguage, message: { zh: string; en: string }): void {
    this.config.logger?.info(this.localize(language, message));
  }

  private logWarn(language: LengthLanguage, message: { zh: string; en: string }): void {
    this.config.logger?.warn(this.localize(language, message));
  }

  private queuePhoneReaderSync(bookId: string): void {
    queuePhoneSync({
      projectRoot: this.config.projectRoot,
      state: this.state,
      bookId,
      logWarn: (message) => this.config.logger?.warn(message),
    });
  }

  async prepareDraftBook(book: BookConfig): Promise<void> {
    let manifest: WorkManifest;
    try {
      manifest = await loadWorkManifest(this.config.projectRoot, book.id);
      if (!createBuiltInWorkProfileRegistry(this.config.projectRoot).require(manifest.profileId).capabilityIds.includes("longform")) {
        throw new Error(`Work "${book.id}" does not declare long-form production capability.`);
      }
      if (manifest.status !== "draft" && await this.state.isCompleteBookDirectory(this.state.bookDir(book.id))) {
        throw new Error(`Book "${book.id}" already exists as a completed Work.`);
      }
      manifest = WorkManifestSchema.parse({
        ...manifest,
        title: book.title,
        language: book.language,
        status: "draft",
        metadata: {
          ...manifest.metadata,
          genre: book.genre,
          platform: book.platform,
          ...(book.fanficMode ? { fanficMode: book.fanficMode } : {}),
        },
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      manifest = createWorkManifest({
        id: book.id,
        title: book.title,
        profileId: "longform-novel",
        language: book.language,
        status: "draft",
        now: book.createdAt,
        lineage: book.parentBookId
          ? [{ relation: "derived-from", sourceWorkId: book.parentBookId }]
          : [],
        metadata: {
          genre: book.genre,
          platform: book.platform,
          ...(book.fanficMode ? { fanficMode: book.fanficMode } : {}),
        },
      });
    }
    await saveWorkManifest(this.config.projectRoot, manifest);
    await this.state.saveBookConfigAt(this.state.bookDir(book.id), book);
    await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: book.id, accept: false });
  }

  private async preserveFailedWork(bookId: string, originalError: unknown): Promise<never> {
    try {
      const manifest = await loadWorkManifest(this.config.projectRoot, bookId);
      await saveWorkManifest(this.config.projectRoot, WorkManifestSchema.parse({
        ...manifest,
        status: "draft",
        updatedAt: new Date().toISOString(),
      }));
      await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: bookId, accept: false });
    } catch (recordError) {
      if ((recordError as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new AggregateError([originalError, recordError], `Work creation failed and candidate artifacts could not be recorded: ${bookId}`);
      }
    }
    throw new Error(
      `Work creation is incomplete; draft Work "${bookId}" and its candidate artifacts were preserved. ${originalError instanceof Error ? originalError.message : String(originalError)}`,
      { cause: originalError },
    );
  }


  private resolveOverride(agentName: string): { model: string; client: LLMClient } {
    const overrides = this.config.modelOverrides;
    const override = overrides?.[agentName]
      ?? (agentName === "chapter-polisher" ? overrides?.reviser : undefined)
      ?? (agentName === "reader-simulator" || agentName === "chapter-plan-reviewer"
        ? overrides?.["reader-simulator"] ?? DEFAULT_READER_SIMULATOR_MODEL_OVERRIDE
        : undefined);
    if (!override) {
      return { model: this.config.model, client: this.config.client };
    }
    const resolved = resolveAgentModelOverride({
      override,
      llm: this.config.defaultLLMConfig,
      defaultModel: this.config.model,
      projectRoot: this.config.projectRoot,
    });
    if (resolved.reuseDefaultClient || !resolved.clientConfig) {
      return { model: resolved.model, client: withAgentReasoningEffort(withLLMModel(this.config.client, resolved.model), override) };
    }
    const cacheKey = resolved.cacheKey ?? resolved.model;
    let client = this.agentClients.get(cacheKey);
    if (!client) {
      client = createLLMClient(resolved.clientConfig);
      this.agentClients.set(cacheKey, client);
    }
    return { model: resolved.model, client: withAgentReasoningEffort(client, override) };
  }

  private agentCtxFor(agent: string, bookId?: string): AgentContext {
    const { model, client } = this.resolveOverride(agent);
    return {
      client,
      model,
      projectRoot: this.config.projectRoot,
      bookId,
      logger: this.config.logger?.child(agent),
      onStreamProgress: this.config.onStreamProgress,
      signal: this.currentAbortSignal(),
      activatedSkills: this.currentActivatedSkills(agent === "chapter-polisher" ? "reviser" : agent),
    };
  }

  public createAgentContext(agent: string, bookId?: string): AgentContext {
    return this.agentCtxFor(agent, bookId);
  }

  private async createProseCleanupReviser(bookId: string): Promise<ReviserAgent> {
    const { skills } = await loadAvailableAgentSkills({ projectRoot: this.config.projectRoot });
    const work = await loadWorkManifest(this.config.projectRoot, bookId);
    // The author voice includes its own cleanup method and punctuation rules.
    const voice = resolveWorkSkillActivations(skills, work).find(({ skill }) => skill.id === "inkos-author-style");
    const skill = voice?.skill ?? createSkillRegistry({ skills }).getSkill(PROSE_CLEANUP_SKILL_ID);
    if (!skill) throw new Error(`Required skill unavailable: ${PROSE_CLEANUP_SKILL_ID}`);
    const context = this.agentCtxFor("reviser", bookId);
    return new ReviserAgent({
      ...context,
      activatedSkills: mergeActivatedSkillGuidance([{ skill, resources: [] }], context.activatedSkills ?? []),
    });
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Atomic operations (composable by OpenClaw or agent mode)
  // ---------------------------------------------------------------------------

  async runRadar(): Promise<RadarResult> {
    const available = await loadAvailableAgentSkills({ projectRoot: this.config.projectRoot });
    const marketSkill = [...available.skills].reverse().find((skill) => skill.id === "inkos-long-market-research");
    if (!marketSkill) throw new Error("Radar requires unavailable skill: inkos-long-market-research");
    const baseContext = this.agentCtxFor("radar");
    const radar = new RadarAgent({
      ...baseContext,
      activatedSkills: mergeActivatedSkillGuidance(
        baseContext.activatedSkills ?? [],
        [{ skill: marketSkill, resources: [] }],
      ),
    }, this.config.radarSources);
    return radar.scan();
  }

  async initBook(book: BookConfig, options: InitBookOptions = {}): Promise<void> {
    book = { ...book, autonomousLongform: book.autonomousLongform ?? true };
    await this.prepareDraftBook(book);
    if (await this.state.isCompleteBookDirectory(this.state.bookDir(book.id))) {
      const saved = await loadWorkManifest(this.config.projectRoot, book.id);
      const foundationPaths = saved.artifacts.flatMap(artifact => artifact.revisions.map(revision => revision.path))
        .filter(path => path === "source/book.json" || path === "source/chapters/index.json" || path.startsWith("source/story/"));
      await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: book.id, accept: true, acceptPaths: foundationPaths });
      return;
    }
    const architect = new ArchitectAgent(this.agentCtxFor("architect", book.id));
    const bookDir = this.state.bookDir(book.id);
    const stagingBookDir = join(
      this.state.booksDir,
      `.tmp-book-create-${book.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    const stageLanguage = await this.resolveBookLanguage(book);
    const effectiveExternalContext = options.externalContext ?? this.config.externalContext;
    if (effectiveExternalContext?.trim()) {
      await commitAtomicFileSet({ rootDir: bookDir, writes: [
        { relativePath: "story/brief.md", content: effectiveExternalContext },
      ] });
    }

    this.logStage(stageLanguage, { zh: "生成基础设定", en: "generating foundation" });
    const foundation = await architect.generateFoundation(book, effectiveExternalContext, undefined, {
        onOutline: (outline) => this.persistDraftFoundationOutline(book.id, outline),
      }).catch((error) => this.preserveFailedWork(book.id, error));
    try {
      this.logStage(stageLanguage, { zh: "保存书籍配置", en: "saving book config" });
      await this.state.saveBookConfigAt(stagingBookDir, book);

      this.logStage(stageLanguage, { zh: "写入基础设定文件", en: "writing foundation files" });
      await architect.writeFoundationFiles(
        stagingBookDir,
        foundation,
        book.language,
      );

      if (effectiveExternalContext && effectiveExternalContext.trim().length > 0) {
        const storyDir = join(stagingBookDir, "story");
        await mkdir(storyDir, { recursive: true });
        await writeFile(join(storyDir, "brief.md"), effectiveExternalContext, "utf-8");
      }

      this.logStage(stageLanguage, { zh: "初始化控制文档", en: "initializing control documents" });
      await this.state.ensureControlDocumentsAt(
        stagingBookDir,
        book.language,
        options.authorIntent ?? effectiveExternalContext,
      );
      if (options.currentFocus?.trim()) {
        await writeFile(
          join(stagingBookDir, "story", "current_focus.md"),
          options.currentFocus.trimEnd() + "\n",
          "utf-8",
        );
      }

      await this.state.saveChapterIndexAt(stagingBookDir, []);

      this.logStage(stageLanguage, { zh: "创建初始快照", en: "creating initial snapshot" });
      await this.state.snapshotStateAt(stagingBookDir, 0);

      if (await this.pathExists(bookDir)) {
        if (await this.state.isCompleteBookDirectory(bookDir)) {
          throw new Error(`Book "${book.id}" already exists as a Work. Use a different title or delete the existing book first.`);
        }
      }
      const writes: Array<{ relativePath: string; content: string }> = [];
      const collect = async (directory: string): Promise<void> => {
        for (const entry of await readdir(join(stagingBookDir, directory), { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) await collect(path);
          else if (entry.isFile()) writes.push({ relativePath: path, content: await readFile(join(stagingBookDir, path), "utf8") });
        }
      };
      await collect("");
      await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: book.id, accept: true,
        writes: writes.map(write => ({...write,relativePath: join("works", book.id, "source", write.relativePath)})),
      });
      await rm(stagingBookDir, { recursive: true, force: true });
    } catch (error) {
      try {
        await rm(stagingBookDir, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Work creation failed and staging cleanup was incomplete: ${book.id}`,
        );
      }
      await this.preserveFailedWork(book.id, error);
    }
  }

  private async persistDraftFoundationOutline(
    bookId: string,
    outline: { readonly storyFrame: string; readonly volumeMap: string },
  ): Promise<void> {
    await commitAtomicFileSet({
      rootDir: this.state.bookDir(bookId),
      writes: [
        { relativePath: join("story", "outline", "story_frame.md"), content: `${outline.storyFrame.trim()}\n` },
        { relativePath: join("story", "outline", "volume_map.md"), content: `${outline.volumeMap.trim()}\n` },
      ],
    });
    await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: bookId, accept: false });
  }

  /** Revise an existing Work foundation without touching runtime chapter state. */
  async reviseFoundation(bookId: string, feedback: string): Promise<void> {
    const sourceBefore = await captureWorkSourceState(this.config.projectRoot, bookId);
    const bookDir = this.state.bookDir(bookId);
    const storyDir = join(bookDir, "story");
    // Accepting imported canon can make the Work active before its foundation
    // exists. Recovery depends on persisted readiness, not that coarse status.
    if (!(await this.state.isCompleteBookDirectory(bookDir))
      || !(await this.pathExists(join(storyDir, "state", "manifest.json")))) {
      await this.recoverDraftFoundation(bookId, feedback);
      return;
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupDir = join(storyDir, `.backup-foundation-${timestamp}`);
    await mkdir(backupDir, { recursive: true });
    await this.copyDirShallow(join(storyDir, "outline"), join(backupDir, "outline"));
    await this.copyDirRecursive(join(storyDir, "roles"), join(backupDir, "roles"));
    await writeFile(
      join(backupDir, "book_rules.md"),
      await readFile(join(storyDir, "book_rules.md"), "utf-8"),
      "utf-8",
    );

    const book = await this.state.loadBookConfig(bookId);
    const [oldStoryFrame, oldVolumeMap, oldBookRules, oldRoles] = await Promise.all([
      readStoryFrame(bookDir),
      readVolumeMap(bookDir),
      readFile(join(storyDir, "book_rules.md"), "utf-8"),
      readCharacterContext(bookDir),
    ]);

    const architect = new ArchitectAgent(this.agentCtxFor("architect", bookId));
    const foundation = await architect.generateFoundation(book, undefined, undefined, {
      reviseFrom: {
        storyFrame: oldStoryFrame,
        volumeMap: oldVolumeMap,
        bookRules: oldBookRules,
        roles: oldRoles,
        userFeedback: feedback,
      },
    });

    await architect.writeFoundationFiles(
      bookDir,
      foundation,
      book.language,
      "revise",
    );
    await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: bookId, accept: true , acceptPaths: await changedWorkSourcePaths(this.config.projectRoot, bookId, sourceBefore) });
  }

  /** Complete a preserved draft without discarding its canon or revision history. */
  private async recoverDraftFoundation(bookId: string, feedback: string): Promise<void> {
    const sourceBefore = await captureWorkSourceState(this.config.projectRoot, bookId);
    const bookDir = this.state.bookDir(bookId);
    const chapters = await this.state.loadChapterIndex(bookId);
    if (chapters.length > 0) {
      throw Object.assign(new Error("Cannot initialize draft state over existing chapters."), { code: "DRAFT_HAS_CHAPTERS" });
    }
    const book = await this.state.loadBookConfig(bookId);
    const context: string[] = [];
    for (const path of ["brief.md", "author_intent.md", "parent_canon.md", "fanfic_canon.md", "style_guide.md", "outline/story_frame.md", "outline/volume_map.md"]) {
      try { context.push(`## ${path}\n${await readFile(join(bookDir, "story", path), "utf8")}`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    context.push(feedback);
    const architect = new ArchitectAgent(this.agentCtxFor("architect", bookId));
    try {
      const foundation = await architect.generateFoundation(book, context.join("\n\n"));
      await architect.writeFoundationFiles(bookDir, foundation, book.language, "revise");
      if (!(await this.pathExists(join(bookDir, "story", "state", "manifest.json")))) {
        await createInitialRuntimeState({ bookDir, language: book.language, hooks: foundation.initialHooks });
      }
      await this.state.ensureControlDocuments(bookId, feedback);
      await this.state.saveChapterIndex(bookId, []);
      await this.state.snapshotState(bookId, 0);
      const referencePath = join(bookDir, "story", "imitation_reference.md");
      if (await this.pathExists(referencePath)) {
        await this.generateStyleGuide(bookId, await readFile(referencePath, "utf8"), "Preserved imitation reference");
      }
      await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: bookId, accept: true , acceptPaths: ["source/book.json", ...await changedWorkSourcePaths(this.config.projectRoot, bookId, sourceBefore)] });
    } catch (error) {
      await this.preserveFailedWork(bookId, error);
    }
  }

  private async copyDirShallow(src: string, dest: string): Promise<void> {
    await mkdir(dest, { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
      const content = await readFile(join(src, entry.name), "utf-8");
      await writeFile(join(dest, entry.name), content, "utf-8");
    }));
  }

  private async copyDirRecursive(src: string, dest: string): Promise<void> {
    await mkdir(dest, { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = join(src, entry.name);
      const destPath = join(dest, entry.name);
      if (entry.isDirectory()) {
        await this.copyDirRecursive(srcPath, destPath);
      } else if (entry.isFile()) {
        const content = await readFile(srcPath, "utf-8");
        await writeFile(destPath, content, "utf-8");
      }
    }
  }

  /** Import external source material and generate fanfic_canon.md */
  async importFanficCanon(
    bookId: string,
    sourceText: string,
    sourceName: string,
    fanficMode: FanficMode,
    options: { readonly accept?: boolean } = {},
  ): Promise<string> {
    const { FanficCanonImporter } = await import("../agents/fanfic-canon-importer.js");
    const importer = new FanficCanonImporter(this.agentCtxFor("fanfic-canon-importer", bookId));
    const language = await this.resolveBookLanguageById(bookId);
    const result = await importer.importFromText(sourceText, sourceName, fanficMode, language);

    const bookDir = this.state.bookDir(bookId);
    const storyDir = join(bookDir, "story");
    await mkdir(storyDir, { recursive: true });
    await writeFile(join(storyDir, "fanfic_canon.md"), result.fullDocument, "utf-8");

    await syncWorkSourceArtifacts({
      projectRoot: this.config.projectRoot,
      workId: bookId,
      accept: options.accept !== false,
      acceptPaths: ["source/story/fanfic_canon.md"],
    });
    return result.fullDocument;
  }

  /** One-step fanfic book creation: create book + import canon + generate foundation */
  async initFanficBook(
    book: BookConfig,
    sourceText: string,
    sourceName: string,
    fanficMode: FanficMode,
  ): Promise<void> {
    const sourceBefore = await captureWorkSourceState(this.config.projectRoot, book.id);
    const stageLanguage = await this.resolveBookLanguage(book);
    await this.prepareDraftBook(book);
    const bookDir = this.state.bookDir(book.id);
    try {
      this.logStage(stageLanguage, { zh: "导入同人正典", en: "importing fanfic canon" });
      const fanficCanon = await this.importFanficCanon(book.id, sourceText, sourceName, fanficMode, { accept: false });

      const architect = new ArchitectAgent(this.agentCtxFor("architect", book.id));
      this.logStage(stageLanguage, { zh: "生成同人基础设定", en: "generating fanfic foundation" });
      const foundation = await architect.generateFanficFoundation(book, fanficCanon, fanficMode, undefined, {
        onOutline: (outline) => this.persistDraftFoundationOutline(book.id, outline),
      });
      this.logStage(stageLanguage, { zh: "写入基础设定文件", en: "writing foundation files" });
      await architect.writeFoundationFiles(
        bookDir,
        foundation,
        book.language,
      );
      this.logStage(stageLanguage, { zh: "初始化控制文档", en: "initializing control documents" });
      await this.state.ensureControlDocuments(book.id, this.config.externalContext);

      this.logStage(stageLanguage, { zh: "创建初始快照", en: "creating initial snapshot" });
      await mkdir(join(bookDir, "chapters"), { recursive: true });
      await this.state.saveChapterIndex(book.id, []);
      await this.state.snapshotState(book.id, 0);
      await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: book.id, accept: true , acceptPaths: ["source/book.json", ...await changedWorkSourcePaths(this.config.projectRoot, book.id, sourceBefore)] });
    } catch (error) {
      await this.preserveFailedWork(book.id, error);
    }
  }

  /**
   * Create a side-story (番外) book: a standalone companion that inherits a
   * parent book's world/characters via parent_canon.md, but tells an INDEPENDENT
   * side plot that does not advance or contradict the parent's main-line state.
   * Reuses importCanon (which already builds the parent-canon reference for
   * side-story writing) + the standard original-foundation architect path.
   */
  async initSpinoffBook(book: BookConfig, parentBookId: string, direction?: string): Promise<void> {
    const sourceBefore = await captureWorkSourceState(this.config.projectRoot, book.id);
    const stageLanguage = await this.resolveBookLanguage(book);
    await this.prepareDraftBook(book);
    const bookDir = this.state.bookDir(book.id);
    if (direction?.trim()) await commitAtomicFileSet({ rootDir: bookDir, writes: [{ relativePath: "story/brief.md", content: direction }] });
    try {
      this.logStage(stageLanguage, { zh: "导入正传正典参照", en: "importing parent canon" });
      const parentCanon = await this.importCanon(book.id, parentBookId);

      const architect = new ArchitectAgent(this.agentCtxFor("architect", book.id));
      const resolvedLanguage = book.language;
      const spinoffContext = buildSpinoffFoundationContext(parentCanon, direction, resolvedLanguage);

      this.logStage(stageLanguage, { zh: "生成番外基础设定", en: "generating side-story foundation" });
      const foundation = await architect.generateFoundation(book, spinoffContext, undefined, {
        onOutline: (outline) => this.persistDraftFoundationOutline(book.id, outline),
      });

      this.logStage(stageLanguage, { zh: "写入基础设定文件", en: "writing foundation files" });
      await architect.writeFoundationFiles(bookDir, foundation, book.language);

      this.logStage(stageLanguage, { zh: "初始化控制文档", en: "initializing control documents" });
      await this.state.ensureControlDocuments(book.id, direction?.trim() || this.config.externalContext);

      this.logStage(stageLanguage, { zh: "创建初始快照", en: "creating initial snapshot" });
      await mkdir(join(bookDir, "chapters"), { recursive: true });
      await this.state.saveChapterIndex(book.id, []);
      await this.state.snapshotState(book.id, 0);
      await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: book.id, accept: true , acceptPaths: ["source/book.json", ...await changedWorkSourcePaths(this.config.projectRoot, book.id, sourceBefore)] });
    } catch (error) {
      await this.preserveFailedWork(book.id, error);
    }
  }

  /**
   * Create an imitation (仿写) book: an ORIGINAL story whose prose imitates the
   * voice of a reference work. The architect builds an original foundation from
   * the user's story idea; the reference text becomes the book's style_guide.md
   * so the writer mimics its style. The style guide is mandatory here (imitation
   * is the whole point), so a failure to generate it surfaces rather than being
   * silently skipped.
   */
  async initImitationBook(
    book: BookConfig,
    referenceText: string,
    storyIdea: string,
    sourceName?: string,
  ): Promise<void> {
    const sourceBefore = await captureWorkSourceState(this.config.projectRoot, book.id);
    await this.prepareDraftBook(book);
    await commitAtomicFileSet({ rootDir: this.state.bookDir(book.id), writes: [
      { relativePath: "story/imitation_reference.md", content: referenceText },
      { relativePath: "story/brief.md", content: storyIdea },
    ] });
    try {
      if (!(await this.state.isCompleteBookDirectory(this.state.bookDir(book.id)))) {
        await this.initBook(book, { externalContext: storyIdea });
      }
      const manifest = await loadWorkManifest(this.config.projectRoot, book.id);
      await saveWorkManifest(this.config.projectRoot, WorkManifestSchema.parse({
        ...manifest,
        status: "draft",
        updatedAt: new Date().toISOString(),
      }));
      const stageLanguage = await this.resolveBookLanguage(book);
      this.logStage(stageLanguage, { zh: "提取参考作品风格指纹", en: "extracting reference style fingerprint" });
      await this.generateStyleGuide(book.id, referenceText, sourceName?.trim() || "reference");
      await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: book.id, accept: true , acceptPaths: ["source/book.json", ...await changedWorkSourcePaths(this.config.projectRoot, book.id, sourceBefore)] });
    } catch (error) {
      await this.preserveFailedWork(book.id, error);
    }
  }

  /** Review the existing chapter and save observations without replanning its story. */
  async reviewChapter(bookId: string, chapterNumber?: number, stateSource?: "rebuilt-checkpoint"): Promise<AuditResult & { readonly chapterNumber: number; readonly delivery?: ReturnType<typeof chapterLengthDelivery> }> {
    return withWorkMutationScope(this.config.projectRoot, bookId, () => this.state.acquireBookLock(bookId),
      () => this.reviewRegisteredChapter(bookId, chapterNumber, stateSource));
  }

  private async reviewRegisteredChapter(bookId: string, chapterNumber?: number, stateSource?: "rebuilt-checkpoint") {
    const book = await this.state.loadBookConfig(bookId);
    const bookDir = this.state.bookDir(bookId);
    const targetChapter = chapterNumber ?? (await this.state.getNextChapterNumber(bookId)) - 1;
    if (targetChapter < 1) {
      throw new Error(`No chapters to audit for "${bookId}"`);
    }

    const content = await this.readChapterContent(bookDir, targetChapter);
    const index = await this.state.loadChapterIndex(bookId);
    const entry = index.find(ch => ch.number === targetChapter);
    if (!entry) {
      throw Object.assign(new Error("The selected chapter has no registered index entry."), {
        code: "CHAPTER_INDEX_ENTRY_MISSING", chapterNumber: targetChapter,
      });
    }
    const hash = chapterReviewContentHash(content, targetChapter);
    const sourceId = `chapter-${targetChapter}`;
    const priorFindings = entry.observations.filter(finding => {
      if (finding.targetHash !== hash || finding.category === "scope" || finding.category === "execution") return false;
      if (finding.assessment === "unavailable") return finding.reviewQuestion !== undefined;
      return finding.assessment === "issue" && (finding.reviewQuestion !== undefined ||
        finding.sourceRefs?.some(ref => ref.sourceId === sourceId));
    });
    const chapterBrief = await readChapterUserBrief(bookDir, targetChapter);
    const governed = await this.prepareExistingChapterContext(book,targetChapter,
      chapterBrief ?? (book.language==='en'?`Review existing chapter ${targetChapter}.`:`审查现有第${targetChapter}章。`), stateSource ? targetChapter : undefined);
    const auditor = new ContinuityAuditor(this.agentCtxFor("auditor", bookId));
    const language = book.language;
    this.logStage(language, {
      zh: `审计第${targetChapter}章`,
      en: `auditing chapter ${targetChapter}`,
    });
    const evaluation = await this.collectReviewObservations({
      auditor,
      book,
      bookDir,
      chapterContent: content,
      chapterNumber: targetChapter,
      language,
      auditOptions: { contextPackage: governed.contextPackage, priorFindings },
    });
    const result: AuditResult = evaluation;

    // Update index with audit result
    const updated = index.map((ch) =>
      ch.number === targetChapter
        ? {
            ...ch,
            updatedAt: new Date().toISOString(),
            observations: [...result.observations],
            reviewedContentHash: result.reviewedContentHash,
          }
        : ch,
    );
    await this.state.saveChapterIndex(bookId, updated);

    await this.emitWebhook("review-complete", bookId, targetChapter, {
      summary: result.summary,
      observationCount: result.observations.length,
    });

    await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: bookId, accept: true, acceptPaths: ["source/chapters/index.json"] });
    const spec=entry.lengthSpec??buildLengthSpec(book.chapterWordCount,book.language,book);
    const delivery=chapterLengthDelivery(countChapterLength(content,spec.countingMode),spec);
    return { ...result, chapterNumber: targetChapter,...(delivery?{delivery}:{}) };
  }

  /** Revise the latest (or specified) chapter from user direction and review observations. */
  async reviseDraft(bookId: string, chapterNumber?: number, mode: ReviseMode = DEFAULT_REVISE_MODE, externalContext?: string, editScope?:{readonly targetText?:string;readonly targetLines?:readonly TextEditRange[]}, selection?: {readonly reviewedContentHash:string;readonly issueIds:readonly string[]}, readerFeedback?: {readonly enabled: boolean}): Promise<ReviseResult> {
    const releaseLock = await this.state.acquireBookLock(bookId);
    try {
    const sourceBefore = await captureWorkSourceState(this.config.projectRoot, bookId);
      const book = await this.state.loadBookConfig(bookId);
      const bookDir = this.state.bookDir(bookId);
      const index = await this.state.loadChapterIndex(bookId);
      // Durable projected progress can lag registered prose, so a reader pass
      // targets the latest chapter actually saved in the index.
      const latestSavedChapter = index.length > 0
        ? Math.max(...index.map((chapter) => chapter.number))
        : 0;
      const targetChapter = chapterNumber ?? (readerFeedback?.enabled
        ? latestSavedChapter
        : latestSavedChapter === 0 ? 1 : (await this.state.getNextChapterNumber(bookId)) - 1);
      if (targetChapter < 1) {
        if (readerFeedback?.enabled) {
          const noChapterLanguage = await this.resolveBookLanguage(book);
          throw Object.assign(new Error(this.localize(noChapterLanguage, {
            zh: `《${book.title}》还没有已保存的章节，无法执行读者模拟与修订。`,
            en: `"${book.title}" has no saved chapter to run a reader pass on.`,
          })), { code: "CHAPTER_NOT_FOUND" });
        }
        throw new Error(`No chapters to revise for "${bookId}"`);
      }

      const stageLanguage = await this.resolveBookLanguage(book);
      // Read the current review observations from the index.
      this.logStage(stageLanguage, {
        zh: `加载第${targetChapter}章修订上下文`,
        en: `loading revision context for chapter ${targetChapter}`,
      });
      const chapterMeta = index.find((ch) => ch.number === targetChapter);
      if (!chapterMeta) {
        if (readerFeedback?.enabled) {
          throw Object.assign(new Error(this.localize(stageLanguage, {
            zh: `第${targetChapter}章尚未保存，无法执行读者模拟与修订。`,
            en: `Chapter ${targetChapter} is not saved yet; there is nothing to run a reader pass on.`,
          })), { code: "CHAPTER_NOT_FOUND" });
        }
        if (!selection && targetChapter === latestSavedChapter + 1 && targetChapter === await this.state.getNextChapterNumber(bookId)) {
          const pending = await pendingChapterCandidate(this.config.projectRoot, bookId, targetChapter,
            buildLengthSpec(book.chapterWordCount, book.language, book));
          if (pending) {
            const { draft, lengthSpec } = pending;
            const hash = chapterReviewContentHash(draft.content, targetChapter);
            const issues = draft.review?.reviewedContentHash === hash
              ? draft.review.observations.filter(item => item.assessment === "issue" && item.category !== "execution"
                && (!item.targetHash || item.targetHash === hash)) : [];
            const instruction = externalContext?.trim() || currentExecutionAuthorRequest()?.trim() || this.localize(stageLanguage, {
              zh: "只修复候选稿中尚未解决的审读问题。", en: "Repair only unresolved findings in this pending draft.",
            });
            const { contextPackage } = await this.prepareExistingChapterContext(book, targetChapter, instruction);
            const edit = await new ReviserAgent(this.agentCtxFor("reviser", bookId)).reviseChapter(
              bookDir, draft.content, targetChapter, issues, mode, book.genre, {
                language: book.language, chapterTitle: draft.title, instruction, contextPackage, lengthSpec, pendingAuthorRequest: instruction,
                targetText: editScope?.targetText, targetLines: editScope?.targetLines, proseChannel: "text",
              });
            this.throwIfOperationAborted();
            if (edit.degraded) throw Object.assign(new Error(edit.degraded), { code: "WORKER_RESULT_INVALID" });
            this.assertChapterContentNotEmpty(edit.revisedContent, targetChapter, "candidate revision");
            const changed = draft.content !== edit.revisedContent;
            if (changed && draft.approvedOpening) {
              const locked = openingBody(draft.approvedOpening, book.language);
              const body = openingBody(edit.revisedContent, book.language);
              if (body !== locked && !body.startsWith(locked + "\n")) {
                throw Object.assign(new Error(this.localize(stageLanguage, {
                  zh: "修订改动了已认可的开篇，保留原候选稿。", en: "Approved opening changed. Original candidate kept.",
                })), { code: "CHAPTER_APPROVED_OPENING_CHANGED" });
              }
            }
            if (changed) await pending.replace(edit.revisedContent);
            return { chapterNumber: targetChapter, candidateOnly: true, changed,
              wordCount: countChapterLength(edit.revisedContent, lengthSpec.countingMode),
              observations: changed ? [] : issues, changedRegion: changedSourceRegion(draft.content, edit.revisedContent),
              editPermission: edit.editPermission };
          }
        }
        if (chapterNumber === undefined && !latestSavedChapter) throw new Error(`No chapters to revise for "${bookId}"`);
        throw new Error(`Chapter ${targetChapter} not found in index`);
      }
      const latestChapter = index.length > 0
        ? Math.max(...index.map((chapter) => chapter.number))
        : targetChapter;
      const isLatestChapter = targetChapter === latestChapter;

      const content = await this.readChapterContent(bookDir, targetChapter);
      const auditor = new ContinuityAuditor(this.agentCtxFor("auditor", bookId));
      const language = book.language;
      const countingMode = resolveLengthCountingMode(language);
      const persistedChapterBrief = await readChapterUserBrief(bookDir, targetChapter);
      const effectiveExternalContext = mergeChapterRevisionInstructions(
        persistedChapterBrief,
        externalContext ?? this.config.externalContext,
      );
      const currentReviewHash=chapterReviewContentHash(content,targetChapter);
      let readerPassSummary: string | undefined;
      let readerSelectedObservations: Observation[] | undefined;
      let readerTargetLines: TextEditRange[] | undefined;
      if (readerFeedback?.enabled) {
        // A standalone reader pass never writes before it has read the accepted
        // source: a failed simulation or review leaves the chapter untouched.
        let simulation: Awaited<ReturnType<ReaderSimulatorAgent["simulateChapter"]>>;
        try {
          const history = await readReaderHistory(bookDir, targetChapter).catch(() => undefined);
          simulation = await new ReaderSimulatorAgent(this.agentCtxFor("reader-simulator", bookId)).simulateChapter({
            storyTitle: book.title,
            genre: book.genre,
            platform: book.platform,
            chapterNumber: targetChapter,
            chapterTitle: chapterMeta.title,
            chapterContent: content,
            previousChapterSummary: history && targetChapter > 1
              ? JSON.stringify({ readerMemory: history.items, previousEnding: history.previousEnding }) : "",
            language,
          });
        } catch (error) {
          this.throwIfOperationAborted();
          if (error instanceof Error && error.name === "AbortError") throw error;
          const reason = error instanceof Error ? error.message : String(error);
          throw Object.assign(new Error(this.localize(language, {
            zh: `读者模拟不可用，已保留第${targetChapter}章原稿：${reason}`,
            en: `Reader simulation unavailable; chapter ${targetChapter} was kept unchanged: ${reason}`,
          })), { code: "READER_SIMULATION_UNAVAILABLE" });
        }
        readerPassSummary = simulation.summary;
        this.throwIfOperationAborted();
        // Only reader findings bound to this exact source version are revisable.
        const readerIssues = chapterRevisionIssues(content, targetChapter, {
          ...chapterMeta,
          observations: simulation.observations.map((observation) => ({
            ...observation,
            targetHash: currentReviewHash,
          })),
        }, language).issues.filter((issue) => issue.executable);
        if (readerIssues.length === 0) {
          const delivery = chapterLengthDelivery(countChapterLength(content, countingMode),
            chapterMeta.lengthSpec ?? buildLengthSpec(book.chapterWordCount, language, book));
          return {
            chapterNumber: targetChapter,
            wordCount: countChapterLength(content, countingMode),
            changed: false,
            observations: [],
            ...(chapterMeta.reviewedContentHash === currentReviewHash
              ? { reviewedContentHash: currentReviewHash }
              : {}),
            readerSummary: readerPassSummary,
            ...(delivery ? { delivery } : {}),
          };
        }
        readerSelectedObservations = readerIssues.map((issue) => issue.observation);
        readerTargetLines = mergeTargetRanges(readerIssues.flatMap((issue) => issue.targetLines));
      }
      let selectedReviewObservations: Observation[] | undefined;
      let selectedTargetLines: TextEditRange[] | undefined;
      let availableReviewIssues: ReturnType<typeof chapterRevisionIssues>["issues"] = [];
      const selectedIssueIds = new Set(selection?.issueIds ?? []);
      if (selection) {
        if (mode !== "spot-fix") throw Object.assign(new Error("Selected review issues require spot-fix mode."), {code:"CHAPTER_REVIEW_SELECTION_MODE_INVALID"});
        if (!selection.issueIds.length || new Set(selection.issueIds).size !== selection.issueIds.length
          || selection.reviewedContentHash !== currentReviewHash) {
          throw Object.assign(new Error("The selected review issues are stale or invalid. Refresh the current chapter review issues."), {code:"CHAPTER_REVIEW_SELECTION_STALE"});
        }
        const available = chapterRevisionIssues(content, targetChapter, chapterMeta, language).issues;
        availableReviewIssues = available;
        const byId = new Map(available.filter((item) => item.executable).map((item) => [item.id, item]));
        const selected = selection.issueIds.map((issueId) => byId.get(issueId));
        if (selected.some((item) => !item)) {
          throw Object.assign(new Error("One or more selected review issues are no longer executable. Refresh the current chapter review issues."), {code:"CHAPTER_REVIEW_SELECTION_INVALID"});
        }
        selectedReviewObservations = selected.map((item) => item!.observation);
        selectedTargetLines = mergeTargetRanges(selected.flatMap((item) => item!.targetLines));
      }
      const readerMode = readerFeedback?.enabled === true;
      const revisionIntent=readerMode
        ? this.localize(language, {
            zh: "只修复引用的读者问题，保留现有章纲、事件、视角与本章结果。",
            en: "Only repair the cited reader issues; preserve the existing chapter plan, events, POV and outcomes.",
          })
        : selection
        ? [effectiveExternalContext?.trim(), ...selectedReviewObservations!.map((item) => [
            item.summary,
            ...item.evidence,
            ...(item.sourceRefs ?? []).map(({ quote }) => quote),
          ].join("\n"))].filter(Boolean).join("\n\n")
        : effectiveExternalContext?.trim() || (language==='en'
        ? `Review and revise the existing chapter ${targetChapter} in ${mode} mode.`
        : `审查并以 ${mode} 模式修订现有第${targetChapter}章。`);
      const reviseControlInput=await this.prepareExistingChapterContext(book,targetChapter,revisionIntent);
      const explicitRevisionRequested = readerMode
        || Boolean(effectiveExternalContext?.trim())
        || selection !== undefined
        || editScope?.targetText !== undefined
        || mode === "rewrite"
        || mode === "rework"
        || mode === "anti-detect";
      const preRevision:AuditResult = readerMode
        ? { observations: readerSelectedObservations!, summary: readerPassSummary ?? (language === "en" ? "Reader findings" : "读者反馈") }
        : selection
        ? { observations: selectedReviewObservations!, summary: language === "en" ? "Selected review findings" : "所选审稿意见" }
        : explicitRevisionRequested
        ? { observations: chapterMeta.observations.filter(observation => (observation.assessment === 'issue' || observation.assessment === 'observation')
            && observation.category !== 'execution' && observation.targetHash === currentReviewHash),
            summary: language === "en" ? "User-directed revision" : "用户定向修订" }
        : await this.collectReviewObservations({
            auditor,
            book,
            bookDir,
            chapterContent: content,
            chapterNumber: targetChapter,
            language,
            auditOptions: {
              contextPackage: reviseControlInput.contextPackage,
            },
          });
      if (!explicitRevisionRequested && preRevision.observations.length === 0) {
        const delivery=chapterLengthDelivery(countChapterLength(content,countingMode),
          chapterMeta.lengthSpec??buildLengthSpec(book.chapterWordCount,language,book));
        return {
          chapterNumber: targetChapter,
          wordCount: countChapterLength(content, countingMode),
          changed: false,
          observations: [],
          reviewedContentHash:preRevision.reviewedContentHash,
          ...(delivery?{delivery}:{}),
        };
      }

      const lengthLanguage = chapterMeta.lengthTelemetry?.countingMode === "en_words"
        ? "en"
        : language;
      const lengthSpec = await this.chapterLengthSpec(book,targetChapter,chapterMeta.lengthSpec??buildLengthSpec(
        book.chapterWordCount,
        lengthLanguage,
        book,
      ));
      const earlierGap = await firstPendingChapterProjection(bookDir, index.filter(ch=>ch.number<targetChapter), await loadRuntimeStateSnapshot(bookDir));
      if (earlierGap !== undefined) throw Object.assign(new Error("The revision depends on a chapter with unreconciled state."), {
        code:"STATE_PROJECTION_GAP",firstPendingChapter:earlierGap,requestedChapter:targetChapter,recovery:projectionRecovery(bookId,earlierGap),
      });
      const baselineChapter = targetChapter - 1;
      const baselineSnapshot = await loadRuntimeStateSnapshotAtChapter({
        bookDir,
        chapterNumber: baselineChapter,
        language,
      }).catch((error) => {
        throw new Error(
          `Cannot revise chapter ${targetChapter} safely: baseline snapshot ${baselineChapter} is unavailable (${String(error)})`,
        );
      });
      const baselineState = renderCurrentStateProjection(baselineSnapshot.currentState, language);
      const baselineHooks = renderHooksProjection(baselineSnapshot.hooks, language);
      const [authorityStoryFrame, authorityBookRules] = await Promise.all([
        readStoryFrame(bookDir).then(productionAuthority), readFile(join(bookDir, "story", "book_rules.md"), "utf-8").then(productionAuthority),
      ]);
      const authorityContext = {storyFrame:authorityStoryFrame,bookRules:authorityBookRules,
        chapterSummaries:renderChapterSummariesProjection(baselineSnapshot.chapterSummaries,language)};

      const reviser = mode === "anti-detect"
        ? await this.createProseCleanupReviser(bookId)
        : new ReviserAgent(this.agentCtxFor("reviser", bookId));
      const revisionVoiceDigest = await activeAuthorVoiceDigest(this.config.projectRoot, bookId);
      const revisionSource = explicitRevisionRequested&&preRevision.observations.length?JSON.stringify({content,observations:preRevision.observations}):content;
      const revisionCandidate=await chapterRevisionCandidate({projectRoot:this.config.projectRoot,bookId,chapterNumber:targetChapter,
        // Saved findings can change what the same author request refers to between retries.
        // A changed voice reference must not resume a candidate written under the old one.
        source:revisionVoiceDigest?`${revisionSource}\n${JSON.stringify({authorVoiceDigest:revisionVoiceDigest})}`:revisionSource,
        authorRequest:currentExecutionAuthorRequest()??revisionIntent,lengthSpec});
      const revisionAuthority=JSON.stringify({version:1,scopeSelectorVersion:2,title:chapterMeta.title,language,baselineSnapshot,authorityContext,
        explicitOperation:currentExecutionAuthorRequest()?undefined:{mode,targetText:editScope?.targetText}});
      const strictEdit = mode === "spot-fix" || mode === "polish";
      const stagedRevision=revisionCandidate.readyForSettlement(revisionAuthority);
      // A previous version may have staged an out-of-bounds edit for settlement.
      const savedRevision = strictEdit && stagedRevision &&
        chapterLengthDelivery(countChapterLength(stagedRevision.revisedContent, lengthSpec.countingMode),lengthSpec)?.issues.length
        ? undefined : stagedRevision;
      this.logStage(stageLanguage, {
        zh: savedRevision?`沿用第${targetChapter}章已保存的修订，继续核对故事状态`:`修订第${targetChapter}章`,
        en: savedRevision?`resuming story-state checks for the saved chapter ${targetChapter} revision`:`revising chapter ${targetChapter}`,
      });
      const revise = () => reviser.reviseChapter(
        bookDir,
        content,
        targetChapter,
        preRevision.observations,
        mode,
        book.genre,
        {
          language,
          chapterTitle:chapterMeta.title,
          instruction:revisionIntent,
          targetText:editScope?.targetText,
          targetLines:readerMode ? readerTargetLines : selection ? selectedTargetLines : editScope?.targetLines,
          candidateText:revisionCandidate.current()?.content,
          onCandidate:async candidate=>revisionCandidate.record(candidate),
          contextPackage: reviseControlInput.contextPackage,
          lengthSpec,
          // A polish or a scoped fix may keep a candidate for retry, never
          // replace a chapter with the closest out-of-bounds submission.
          keepNearestLength: !strictEdit,
          // Revised chapter prose leaves the model the way the first draft does.
          proseChannel: "text",
        },
      ).then(output=>{
        if (output.degraded) {
          throw Object.assign(new Error(output.degraded), { code: "WORKER_RESULT_INVALID" });
        }
        if (strictEdit && output.revisedContent !== content) assertChapterLength(output.revisedContent, lengthSpec);
        return output;
      }).catch(error=>{
        const candidate=revisionCandidate.current();
        if(candidate)Object.assign(error,{candidatePreserved:true,candidateLength:candidate.count,recovery:{action:'longform__revise_chapter',workId:bookId,
          parameters:{bookId,chapterNumber:targetChapter,mode,...(externalContext?{instruction:externalContext}:{}),...(editScope?.targetText?{targetText:editScope.targetText}:{})},
          reason:'The accepted source is unchanged. Retry resumes the closest saved candidate under the same original author request and source; it is still subject to scope, length, review and state checks.'}});
        throw error;
      });

      const reviseOutput = savedRevision ?? await revise();
      if (reviseOutput.revisedContent.length === 0) {
        throw new Error("Reviser returned empty content");
      }
      if(reviseOutput!==savedRevision)await revisionCandidate.prepareSettlement(reviseOutput,revisionAuthority);
      const revisedContent = reviseOutput.revisedContent;
      const changed = revisedContent !== content;
      if (readerMode && !changed) {
        // The reviser kept the accepted prose: nothing to settle, review or write.
        const unchangedCount = countChapterLength(content, countingMode);
        const delivery = chapterLengthDelivery(unchangedCount,
          chapterMeta.lengthSpec ?? buildLengthSpec(book.chapterWordCount, language, book));
        await revisionCandidate.complete();
        return {
          chapterNumber: targetChapter,
          wordCount: unchangedCount,
          changed: false,
          observations: [],
          ...(chapterMeta.reviewedContentHash === currentReviewHash
            ? { reviewedContentHash: currentReviewHash }
            : {}),
          readerSummary: readerPassSummary,
          ...(delivery ? { delivery } : {}),
        };
      }
      const revisedCount = countChapterLength(revisedContent, lengthSpec.countingMode);
      const writer = new WriterAgent(this.agentCtxFor("writer", bookId));
      const stateValidator = new StateValidatorAgent(this.agentCtxFor("state-validator", bookId));
      let settledRevision = await writer.settleChapterState({
        book,
        bookDir,
        chapterNumber: targetChapter,
        baselineChapter,
        title: chapterMeta.title,
        content: revisedContent,
        chapterIntent: reviseControlInput.chapterIntent,
        contextPackage: reviseControlInput.contextPackage,
      }).catch(error=>{
        Object.assign(error,{candidatePreserved:true,recovery:{action:'longform__revise_chapter',workId:bookId,
          parameters:{bookId,chapterNumber:targetChapter,mode,...(externalContext?{instruction:externalContext}:{}),...(editScope?.targetText?{targetText:editScope.targetText}:{})},
          reason:'The scope- and length-checked revision is saved but not published. Retry continues its story-state projection and review without regenerating prose while the original source, author request and story authority are unchanged.'}});
        throw error;
      });
      let stateValidation = await stateValidator.validate(
        revisedContent,
        targetChapter,
        baselineState,
        settledRevision.updatedState,
        baselineHooks,
        settledRevision.updatedHooks,
        language,
        withStateProjectionContext(authorityContext,baselineSnapshot,settledRevision.runtimeStateSnapshot),
      );
      if (!stateValidation.consistent || stateValidation.reconciliationRequired) {
        const recovery = await reconcileChapterStateAfterReview({
          writer,
          validator: stateValidator,
          book,
          bookDir,
          chapterNumber: targetChapter,
          baselineChapter,
          title: chapterMeta.title,
          content: revisedContent,
          reducedControlInput: {
            chapterIntent: reviseControlInput.chapterIntent,
            contextPackage: reviseControlInput.contextPackage,
          },
          oldState: baselineState,
          oldHooks: baselineHooks,
          originalValidation: stateValidation,
          initialOutput: settledRevision,
          authorityContext,
          previousProjection:baselineSnapshot,
          language,
          logger: this.config.logger,
        });
        settledRevision = recovery.kind === "reconciled" ? recovery.output : await preserveCanonicalRuntimeState({bookDir,language},recovery.output);
        stateValidation = recovery.validation;
      }
      const postRevision = await this.collectReviewObservations({
        auditor,
        book,
        bookDir,
        chapterContent: revisedContent,
        chapterNumber: targetChapter,
        language,
        auditOptions: {
          contextPackage: reviseControlInput.contextPackage,
        },
      });
      const carriedUnselectedObservations = selection ? preserveUnselectedChapterRevisionIssues({
        content,
        revisedContent,
        chapterNumber: targetChapter,
        chapterTitle: chapterMeta.title,
        language,
        issues: availableReviewIssues,
        selectedIssueIds,
        editedLines: selectedTargetLines ?? [],
        postReview: postRevision.observations,
      }) : [];
      const postRevisionObservations = [
        ...postRevision.observations,
        ...carriedUnselectedObservations,
        ...(stateValidation.observations.length > 0
          ? stateValidation.observations
          : !stateValidation.consistent || stateValidation.reconciliationRequired
            ? [unresolvedStateObservation(language)]
            : []),
      ];
      const revisionBaseCount = countChapterLength(content, lengthSpec.countingMode);
      const lengthTelemetry = this.buildLengthTelemetry({
        lengthSpec,
        writerCount: revisionBaseCount,
        postReviseCount: revisedCount,
        finalCount: revisedCount,
        repairApplied: revisedContent !== content,
      });

      const remainingObservations = postRevisionObservations;

      // Save revised chapter file
      this.logStage(stageLanguage, {
        zh: `落盘第${targetChapter}章修订结果`,
        en: `persisting revision for chapter ${targetChapter}`,
      });
      const chaptersDir = join(bookDir, "chapters");
      const files = await readdir(chaptersDir);
      const paddedNum = String(targetChapter).padStart(4, "0");
      const existingFile = files.find((f) => f.startsWith(paddedNum) && f.endsWith(".md"));
      if (!existingFile) {
        throw new Error(`Chapter ${targetChapter} file not found in ${chaptersDir} (expected filename starting with ${paddedNum})`);
      }
      if (changed) await archiveChapterVersion(bookDir, targetChapter, content, "revision");
      const reviseLang = book.language;

      const downstreamRevisionNotice = language === "en"
        ? `Chapter ${targetChapter} changed; re-review this downstream chapter for continuity.`
        : `第${targetChapter}章已重写，请重新检查本章与前文的连续性。`;
      const updatedIndex = index.map((ch) => {
        if (ch.number === targetChapter) {
          return {
            ...ch,
            wordCount: revisedCount,
            updatedAt: new Date().toISOString(),
            observations: [...postRevisionObservations],
            reviewedContentHash: postRevision.reviewedContentHash,
            provenance: "edited" as const,
            pendingStateProjection: isLatestChapter && settledRevision.runtimeStateApplied ? undefined : {
              status:"degraded" as const, missingStages:["state-projection" as const], lastAppliedChapter:baselineChapter,
              code:!isLatestChapter ? "STATE_PROJECTION_SOURCE_CHANGED" : stateValidation.failureCode ?? "STATE_PROJECTION_UNRESOLVED",
            },
            lengthTelemetry,
            lengthSpec,
          };
        }
        if (ch.number > targetChapter) {
          return {
            ...ch,
            updatedAt: new Date().toISOString(),
            observations: [
              ...ch.observations.filter((observation) => observation.code !== "upstream-revision"),
              {
                code: "upstream-revision",
                summary: downstreamRevisionNotice,
                evidence: [],
              },
            ],
          };
        }
        return ch;
      });

      // Only the latest chapter owns current truth. Reworking an older chapter
      // invalidates its descendants, but must not rewind the live story state.
      if (isLatestChapter) {
        await writer.saveChapter(bookDir, settledRevision, reviseLang, updatedIndex);
      } else {
        await commitAtomicFileSet({
          rootDir: bookDir,
          writes: [
            {
              relativePath: join("chapters", existingFile),
              content: renderChapterDocument(targetChapter,chapterMeta.title,revisedContent,reviseLang),
            },
            {
              relativePath: join("chapters", "index.json"),
              content: `${JSON.stringify(updatedIndex, null, 2)}\n`,
            },
          ],
        });
      }

      // Re-snapshot
      this.logStage(stageLanguage, {
        zh: `更新第${targetChapter}章索引与快照`,
        en: `updating chapter index and snapshots for chapter ${targetChapter}`,
      });

      await this.emitWebhook("revision-complete", bookId, targetChapter, {
        wordCount: revisedCount,
        observationCount: remainingObservations.length,
      });

      await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: bookId, accept: true , acceptPaths: await changedWorkSourcePaths(this.config.projectRoot, bookId, sourceBefore) });
      this.queuePhoneReaderSync(bookId);
      await revisionCandidate.complete();
      return {
        chapterNumber: targetChapter,
        wordCount: revisedCount,
        changed,
        ...(reviseOutput.editPermission ? {editPermission: reviseOutput.editPermission} : {}),
        changedRegion:changedSourceRegion(chapterDocumentBody(content,targetChapter,chapterMeta.title,language),revisedContent),
        observations: remainingObservations,
        reviewedContentHash:postRevision.reviewedContentHash,
        lengthTelemetry,
        ...(readerPassSummary !== undefined ? { readerSummary: readerPassSummary } : {}),
        ...(chapterLengthDelivery(revisedCount,lengthSpec)?{delivery:chapterLengthDelivery(revisedCount,lengthSpec)}:{}),
      };
    } finally {
      await releaseLock();
    }
  }

  // ---------------------------------------------------------------------------
  // Long-form production capability
  // ---------------------------------------------------------------------------

  async writeNextChapter(
    bookId: string,
    wordCount?: number,
    temperatureOverride?: number,
    externalContext?: string,
  ): Promise<ChapterPipelineResult> {
    this.throwIfOperationAborted();
    const releaseLock = await this.state.acquireBookLock(bookId);
    try {
      const result = await this._writeNextChapterLocked(
        bookId,
        wordCount,
        temperatureOverride,
        externalContext ?? this.config.externalContext,
      );
      return result;
    } finally {
      await releaseLock();
    }
  }

  /** Regenerate on a pre-chapter checkpoint, then publish only the audited replacement. */
  async regenerateChapter(bookId: string, chapterNumber?: number, instruction?: string): Promise<ReviseResult> {
    this.throwIfOperationAborted();
    const releaseLock = await this.state.acquireBookLock(bookId);
    try {
      const book = await this.state.loadBookConfig(bookId);
      const bookDir = this.state.bookDir(bookId);
      const index = await this.state.loadChapterIndex(bookId);
      const latest = Math.max(0, ...index.map((chapter) => chapter.number));
      const target = chapterNumber ?? latest;
      const original = index.find((chapter) => chapter.number === target);
      if (!original) throw new Error(`Chapter ${target} not found in index`);
      const padded = String(target).padStart(4, "0");
      const matches = (name: string) => name.startsWith(`${padded}_`) && name.endsWith(".md");
      const originalFile = (await readdir(join(bookDir, "chapters"))).find(matches);
      if (!originalFile) throw new Error(`Chapter ${target} manuscript not found`);
      const originalContent = await this.readChapterContent(bookDir, target);
      const authorRequest = currentExecutionAuthorRequest();
      if (authorRequest?.trim()) {
        const permission = await new SourceLocatorAgent(this.agentCtxFor("reviser", bookId))
          .select(originalContent, authorRequest, { kind: "chapter", chapterNumber: target, title: original.title });
        if (!permission.wholeDocument) {
          throw Object.assign(new Error("Regeneration requires author permission to replace the whole chapter."),
            { code: "ARTIFACT_EDIT_NOT_AUTHORIZED", chapterNumber: target });
        }
      }
      const priorSnapshot = await loadRuntimeStateSnapshotAtChapter({ bookDir, chapterNumber: target, language: book.language });
      const priorSummary = priorSnapshot.chapterSummaries.rows.find((row) => row.chapter === target);
      const priorOutcomes = [priorSummary?.stateChanges, priorSummary?.hookActivity].filter(Boolean).join("\n");
      const storedBrief = await readChapterUserBrief(bookDir, target);
      const externalContext = mergeChapterRevisionInstructions(storedBrief, instruction);
      const stageRoot = await mkdtemp(join(tmpdir(), "inkos-chapter-regeneration-"));
      const stagedState = new StateManager(stageRoot);
      const stagedBookDir = stagedState.bookDir(bookId);
      try {
        await mkdir(dirname(stagedBookDir), { recursive: true });
        await cp(bookDir, stagedBookDir, { recursive: true, dereference: true, filter: (path) => {
          const [directory, group, file] = relative(bookDir, path).split(/[\\/]/u);
          if (directory === ".write.lock" || directory?.startsWith(".inkos-file-txn-")) return false;
          if (directory === "chapters" && group) {
            if (group.startsWith(".")) return false;
            const number = /^(\d+)_/u.exec(group)?.[1];
            if (number && Number(number) >= target) return false;
          }
          if (directory === "story" && group?.startsWith("memory.db")) return false;
          if (directory === "story" && group === "snapshots" && file && Number(file) >= target) return false;
          if (directory === "story" && group === "runtime" && file) {
            const number = /^chapter-(\d+)\./u.exec(file)?.[1];
            if (number && Number(number) >= target) return false;
          }
          return true;
        } });
        await stagedState.saveChapterIndex(bookId, index.filter((entry) => entry.number < target));
        if (!await stagedState.restoreState(bookId, target - 1)) {
          throw new Error(`Cannot regenerate chapter ${target} without the preceding story checkpoint`);
        }
        const result = await withChapterDraftEvidence(() => this._executeNextChapterLocked(bookId, undefined, undefined, externalContext, undefined, {
          state: stagedState, lengthSpec: original.lengthSpec, title: original.title,
          feedback: this.localize(book.language, {
            zh: `从作者正典和上章检查点重新规划。保留本章原已兑现且影响后续的结果，场次、过渡和日常过程可以重排。\n${priorOutcomes}`,
            en: `Plan afresh from author canon and the preceding checkpoint. Preserve this chapter's accepted consequences that matter downstream. Scenes, transitions and routine steps may be reorganized.\n${priorOutcomes}`,
          }),
        }));
        const regenerated = (await stagedState.loadChapterIndex(bookId)).find((entry) => entry.number === target);
        const stagedFile = (await readdir(join(stagedBookDir, "chapters"))).find(matches);
        if (!regenerated || !stagedFile) throw new Error(`Regenerated chapter ${target} has no audited manuscript`);
        this.throwIfOperationAborted();
        const content = await this.readChapterContent(stagedBookDir, target);
        const changed = content !== originalContent;
        const sourceRoot = join("works", bookId, "source");
        const runtime = join("story", "runtime");
        const chapterFiles = (await readdir(join(stagedBookDir, runtime)))
          .filter((file) => file.startsWith(`chapter-${padded}.`));
        const isLatest = target === latest;
        const statePaths = ["current_state.md", "pending_hooks.md", "chapter_summaries.md",
          ...["manifest.json", "current_state.json", "hooks.json", "chapter_summaries.json"].map((file) => join("state", file))];
        const paths = [join("chapters", stagedFile), ...chapterFiles.map((file) => join(runtime, file)),
          ...(isLatest ? statePaths.flatMap((path) => [join("story", path), join("story", "snapshots", String(target), path)]) : []),
          ...(isLatest && book.autonomousLongform ? [productionPlanPath(target)] : [])];
        const writes = await Promise.all(paths.map(async (path) => ({
          relativePath: join(sourceRoot, path === join("chapters", stagedFile) ? join("chapters", originalFile) : path),
          content: await readFile(join(stagedBookDir, path)),
        })));
        const notice = this.localize(book.language, {
          zh: `第${target}章已重新生成，请重新检查本章与前文的连续性。`,
          en: `Chapter ${target} was regenerated; re-review this chapter for continuity.`,
        });
        const nextIndex = index.map((entry): ChapterMeta => {
          if (entry.number === target) return { ...regenerated, createdAt: original.createdAt,
            pendingStateProjection: isLatest ? regenerated.pendingStateProjection : !changed ? original.pendingStateProjection : {
              status: "degraded", missingStages: ["state-projection"], lastAppliedChapter: target - 1, code: "STATE_PROJECTION_SOURCE_CHANGED",
            } };
          if (entry.number < target || !changed) return entry;
          return { ...entry, observations: [...entry.observations.filter((finding) => finding.code !== "upstream-revision"),
            { code: "upstream-revision", evidence: [], summary: notice }] };
        });
        if (changed) await archiveChapterVersion(bookDir, target, originalContent, "regeneration");
        await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: bookId, accept: true, writes: [
          ...writes, { relativePath: join(sourceRoot, "chapters", "index.json"), content: `${JSON.stringify(nextIndex, null, 2)}\n` },
        ] });
        await removeChapterCandidate(this.config.projectRoot, bookId, target).catch((error: unknown) => this.config.logger?.warn(
          `Could not remove the saved draft for chapter ${target}: ${error instanceof Error ? error.message : String(error)}`,
        ));
        this.queuePhoneReaderSync(bookId);
        return { chapterNumber: target, wordCount: result.wordCount, changed, observations: result.review.observations,
          reviewedContentHash: result.review.reviewedContentHash, changedRegion: changedSourceRegion(originalContent, content),
          lengthTelemetry: result.lengthTelemetry, delivery: result.delivery };
      } finally {
        await rm(stageRoot, { recursive: true, force: true }).catch((error: unknown) => this.config.logger?.warn(
          `Could not remove the chapter regeneration workspace ${stageRoot}: ${error instanceof Error ? error.message : String(error)}`,
        ));
      }
    } finally {
      await releaseLock();
    }
  }


  async writeChapters(
    bookId: string,
    chapterCount: number,
    options: WriteChaptersOptions = {},
  ): Promise<ReadonlyArray<ChapterPipelineResult>> {
    if (!Number.isInteger(chapterCount) || chapterCount < 1) {
      throw new Error(`chapterCount must be a positive integer; received ${chapterCount}.`);
    }

    this.throwIfOperationAborted();
    const releaseLock = await this.state.acquireBookLock(bookId);
    try {
      await recoverAtomicFileSets(this.config.projectRoot);
      await recoverAtomicFileSets(this.state.bookDir(bookId));
      if (options.startChapterNumber !== undefined) {
        const startChapterNumber = options.startChapterNumber;
        if (!Number.isInteger(startChapterNumber) || startChapterNumber < 1) {
          throw Object.assign(new Error("startChapterNumber must be a positive integer."), { code: "CHAPTER_WRITE_RANGE_INVALID" });
        }
        const nextChapterNumber = await this.state.getNextChapterNumber(bookId);
        if (startChapterNumber !== nextChapterNumber) {
          throw Object.assign(new Error("The requested chapter range does not begin at the next unwritten chapter."), {
            code: "CHAPTER_WRITE_RANGE_CONFLICT", workId: bookId,
            requestedRange: { startChapterNumber, endChapterNumber: startChapterNumber + chapterCount - 1 },
            nextChapterNumber,
            recovery: { action: "workspace__inspect_work", parameters: { workId: bookId },
              requestedRange: { startChapterNumber, endChapterNumber: startChapterNumber + chapterCount - 1 }, nextChapterNumber,
              reason: "Inspect the persisted chapters. Review, revise or export existing targets; write only the still-missing range authorized by the author." },
          });
        }
      }
      const results: ChapterPipelineResult[] = [];
      for (let index = 0; index < chapterCount; index += 1) {
        this.throwIfOperationAborted();
        const result = await this._writeNextChapterLocked(
          bookId,
          options.wordCount,
          options.temperatureOverride,
          options.externalContext ?? this.config.externalContext,
          options.onStage,
          options.approvedOpening,
        ).catch(async error=>{
          if(error.candidatePreserved){const next=await this.state.getNextChapterNumber(bookId);Object.assign(error,{recovery:{action:'longform__write_chapters',workId:bookId,
             parameters:{bookId,startChapterNumber:next,chapterCount:chapterCount-index,...(options.wordCount?{chapterWordCount:options.wordCount}:{}),...(options.externalContext?{instruction:options.externalContext}:{}),
               ...(options.approvedOpening?{approvedOpening:options.approvedOpening}:{})},
            reason:(error as {pauseProduction?:boolean}).pauseProduction
              ? 'Production paused after quality checks: completed chapters remain saved and the unfinished candidate is preserved. Do not retry longform__write_chapters automatically in a loop without user direction or fixing the underlying cause; report the preserved candidate summary and specific issues to the user first.'
              : 'Completed chapters remain saved. Retry only this remaining range; the unfinished chapter resumes its closest candidate before story-state settlement.'}});}
          throw error;
        });
        results.push(result);
        options.onChapterComplete?.(result, results.length, chapterCount);
        if (result.workCompleted) break;
      }
      return results;
    } finally {
      await releaseLock();
    }
  }

  async resyncChapterStateAndAudit(
    bookId: string,
    chapterNumber?: number,
    options: { readonly allowNewHooks?: boolean } = {},
  ): Promise<{
    readonly chapter: RebuiltChapterState;
    readonly audit: AuditResult & { readonly chapterNumber: number };
  }> {
    return withWorkMutationScope(this.config.projectRoot, bookId, () => this.state.acquireBookLock(bookId), async () => {
      const chapter = await this._resyncChapterArtifactsLocked(bookId, chapterNumber, options);
      const audit = await this.reviewRegisteredChapter(bookId, chapter.chapterNumber, "rebuilt-checkpoint").catch(cause => {
        this.throwIfOperationAborted();
        throw Object.assign(new Error("The rebuilt state was saved; the subsequent chapter audit did not finish.", {cause}),{
          code:"STATE_PROJECTION_AUDIT_UNAVAILABLE",rebuiltChapters:chapter.rebuiltChapters,
          recovery:{action:"longform__review_chapter",parameters:{bookId,chapterNumber:chapter.chapterNumber}},
        });
      });
      return { chapter, audit };
    });
  }

  private async _writeNextChapterLocked(
    bookId: string,
    wordCount?: number,
    temperatureOverride?: number,
    externalContext?: string,
    onStage?: WriteChaptersOptions["onStage"],
    approvedOpening?: string,
  ): Promise<ChapterPipelineResult> {
    const bookDir = this.state.bookDir(bookId);
    await recoverAtomicFileSets(this.config.projectRoot);
    await recoverAtomicFileSets(bookDir);
    if (!await this.state.isCompleteBookDirectory(bookDir)) {
      throw Object.assign(new Error(`Work "${bookId}" is not ready for chapter writing. Complete or recover its foundation first.`), {
        code: "WORK_NOT_READY", workId: bookId, recoveryAction: "revise_foundation",
      });
    }
    const chapterNumber = await this.state.getNextChapterNumber(bookId);
    const paddedChapter = String(chapterNumber).padStart(4, "0");
    const book = await this.state.loadBookConfig(bookId);
    if (book.autonomousLongform && book.status === "completed") {
      throw Object.assign(new Error("The work has reached its conclusion."), { code: "WORK_ALREADY_COMPLETED", pauseProduction: true });
    }
    const sourceBefore = book.autonomousLongform ? undefined : await captureWorkSourceState(this.config.projectRoot, bookId);
    const execute = () => this._executeNextChapterLocked(
      bookId,
      wordCount,
      temperatureOverride,
      externalContext,
      onStage,
      undefined,
      approvedOpening,
    );
    const result = book.autonomousLongform
      ? await withChapterSteps(this.config.projectRoot, bookId, chapterNumber, execute) : await execute();
    const chapterFile = (await readdir(join(bookDir, "chapters")))
      .find((file) => file.startsWith(`${paddedChapter}_`) && file.endsWith(".md"));
    if (!chapterFile) {
      throw new Error(`Chapter ${chapterNumber} completed without a persisted chapter artifact.`);
    }
    // Publish at the same chapter boundary as native progress. A later model
    // failure in this batch must not hide already completed chapters from Work readers.
    if (sourceBefore) await syncWorkSourceArtifacts({projectRoot:this.config.projectRoot,workId:bookId,accept:true,
      acceptPaths:await changedWorkSourcePaths(this.config.projectRoot,bookId,sourceBefore)});
    onStage?.(chapterNumber, "save", "completed");
    return result;
  }

  private async _executeNextChapterLocked(
    bookId: string,
    wordCount?: number,
    temperatureOverride?: number,
    externalContext?: string,
    onStage?: WriteChaptersOptions["onStage"],
    regeneration?: { state: StateManager; lengthSpec?: LengthSpec; title: string; feedback: string },
    approvedOpening?: string,
  ): Promise<ChapterPipelineResult> {
    this.throwIfOperationAborted();
    const state = regeneration?.state ?? this.state;
    await state.ensureControlDocuments(bookId);
    const book = await state.loadBookConfig(bookId);
    const bookDir = state.bookDir(bookId);
    const chapterNumber = await state.getNextChapterNumber(bookId);
    const runtimeSnapshot = await loadRuntimeStateSnapshot(bookDir);
    const previousProductionPlan = book.autonomousLongform ? await readProductionPlan(bookDir, chapterNumber - 1, runtimeSnapshot) : undefined;
    const originalRequest = currentExecutionAuthorRequest()?.trim();
    const autonomous = book.autonomousLongform && !regeneration;
    const request = (originalRequest ?? externalContext ?? "").trim();
    const stored = !regeneration ? await writingCheckpoint(this.config.projectRoot, bookId, chapterNumber) : undefined;
    const checkpoint = autonomous || stored?.editorial ? stored : undefined;
    const mode = autonomous || checkpoint ? chapterRequestMode(request, chapterNumber) : "update";
    const pending = mode === "restart" ? undefined : checkpoint;
    const autonomousRequest = mode === "continue" ? pending?.writingRequest ?? previousChapterRequest() ?? request : request;
    approvedOpening = chapterNumber === 1 ? approvedOpening ?? checkpoint?.approvedOpening : undefined;
    const writingDirection = book.autonomousLongform && autonomousRequest ? autonomousRequest : externalContext;
    const recentStory = book.autonomousLongform && chapterNumber > 1 ? {
      source: "runtime/recent-published-story", protection: "protected" as const,
      reason: "Recent actual pressures, events and consequences, for choosing the next story turn.",
      excerpt: JSON.stringify(runtimeSnapshot.chapterSummaries.rows.slice(-3).map(({ chapter, events, stateChanges, hookActivity }) => ({ chapter, events, stateChanges, hookActivity }))),
    } : undefined;
    const chapterIndexBeforePersist = await state.loadChapterIndex(bookId);
    const gap = await firstPendingChapterProjection(bookDir, chapterIndexBeforePersist, runtimeSnapshot);
    if (gap !== undefined) {
      throw Object.assign(new Error("An earlier saved chapter still needs state reconciliation before continuing."), {
        code:"STATE_PROJECTION_GAP", firstPendingChapter:gap, requestedChapter:chapterNumber, recovery:projectionRecovery(bookId,gap),
      });
    }
    const stageLanguage = await this.resolveBookLanguage(book);
    const report = (stage: ChapterProductionStage, status: ChapterProductionStageStatus) => onStage?.(chapterNumber, stage, status);
    report("prepare", "running");
    this.logStage(stageLanguage, { zh: "准备章节输入", en: "preparing chapter inputs" });
    const pipelineLang = book.language;
    const defaults = buildLengthSpec(book.chapterWordCount, pipelineLang, book);
    const inheritedLength = pending?.customLength !== false && pending?.lengthSpec?.countingMode === defaults.countingMode
      ? pending.lengthSpec : undefined;
    const fallback = regeneration?.lengthSpec ?? inheritedLength ?? defaults;
    const lengthInput = wordCount && !regeneration ? buildLengthSpec(wordCount, pipelineLang, fallback) : fallback;
    const requestedLength = pending && mode === "continue" ? lengthInput : await this.chapterLengthSpec(book, chapterNumber, lengthInput);
    const customLength = requestedLength.target !== defaults.target || requestedLength.minChapterLength !== defaults.minChapterLength
      || requestedLength.maxChapterLength !== defaults.maxChapterLength;
    const history = await readReaderHistory(bookDir, chapterNumber).catch(() => {
      this.logWarn(stageLanguage, { zh: "追更记忆读取失败，本章独立盲读。", en: "Reader history unavailable. Reading this chapter alone." });
      return { lineage: "", items: [], previousEnding: undefined };
    });
    const readerFeedback = readerAdvice(history, chapterNumber);
    const prepare = (replanningFeedback?: string) => this.prepareWriteInput(
      book, bookDir, chapterNumber, writingDirection, { lengthSpec: requestedLength, productionPlan: previousProductionPlan, recentStory, readerFeedback,
        replanningFeedback: [regeneration?.feedback, replanningFeedback].filter(Boolean).join("\n") || undefined },
    );
    const storyDir = join(bookDir, "story");
    const [authorityStoryFrame, authorityBookRules, styleGuide, authorAuthorities] = await Promise.all([
      readStoryFrame(bookDir).then(productionAuthority), readFile(join(storyDir, "book_rules.md"), "utf8").then(productionAuthority),
      readFile(join(storyDir, "style_guide.md"), "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; }),
      book.autonomousLongform ? Promise.all(["author_intent.md", "brief.md", "current_focus.md", "book_rules.json", "outline/volume_map.md"]
        .map(path => readFile(join(storyDir, path), "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; }))) : undefined,
    ]);
    // Only a work whose samples actually reach the model may resume a candidate written under them.
    const authorVoiceDigest = await activeAuthorVoiceDigest(this.config.projectRoot, bookId);
    // Role files are collected concurrently. Sort their serialized values so file
    // enumeration order cannot invalidate an otherwise identical review.
    const roles = autonomous ? (await readRoleCards(bookDir)).map(card => JSON.stringify(card)).sort() : undefined;
    const candidateFor = (spec: LengthSpec, authorRequest: string, chapterMemo: unknown) => chapterRevisionCandidate({
      projectRoot: this.config.projectRoot, bookId, chapterNumber,
      source: JSON.stringify({ runtimeSnapshot, authorityStoryFrame, authorityBookRules, styleGuide, genre: book.genre, language: book.language,
        ...(authorVoiceDigest ? { authorVoiceDigest } : {}),
        ...(book.autonomousLongform ? { autonomous: true, previousProductionPlan, authorAuthorities, roles } : { chapterMemo }),
        ...(approvedOpening ? { approvedOpening } : {}), ...(regeneration ? { regeneration: regeneration.feedback } : {}),
      }),
      authorRequest, lengthSpec: spec, writing: !regeneration, approvedOpening, customLength, startFresh: mode === "restart" });
    // A cache hit requires the exact current authorities, request and hard bounds.
    // Otherwise only the pending text can be reused, never the old approval.
    const resumable = autonomous ? await candidateFor(requestedLength, autonomousRequest, undefined) : undefined;
    const acceptedDraft = resumable?.accepted();
    const savedInput = (acceptedDraft?.writeInput ?? resumable?.current()?.planInput) as Awaited<ReturnType<typeof prepare>> | undefined;
    const restoredInput = savedInput && resumable?.current()?.lengthSpec?.target === requestedLength.target && typeof savedInput.chapterMemo?.body === "string"
      && Array.isArray(savedInput.contextPackage?.selectedContext) ? savedInput : undefined;
    if (resumable) await beginChapterSteps([resumable.identity, requestedLength, temperatureOverride, readerFeedback],
      autonomousRequest, mode === "restart");
    let writeInput = restoredInput ?? await chapterStep(["prepare", writingDirection], () => prepare());
    let lengthSpec = writeInput.lengthSpec ?? requestedLength;
    let replanCount = 0;
    const maxReplans = configuredAttemptLimit(this.config.chapterQualityLimits?.maxReplans, 1, 3);
    const replan = async (feedback: string) => {
      if (replanCount >= maxReplans) return false;
      replanCount += 1;
      recordExecutionEvidence("chapter-structure-replan", { chapterNumber, feedback });
      report("replan", "running");
      this.logStage(stageLanguage, { zh: "调整章节结构后重新写稿", en: "replanning the chapter before redrafting" });
      writeInput = await prepare(feedback).catch((error) => {
        const candidate = draftCandidate.current();
        if (candidate) Object.assign(error, { candidatePreserved: true, candidateLength: candidate.count });
        throw error;
      });
      lengthSpec = writeInput.lengthSpec ?? requestedLength;
      draftCandidate = await candidateForPlan();
      report("replan", "completed");
      report("draft", "running");
      return true;
    };
    report("prepare", "completed");
    const controlInput = () => ({
      chapterIntent: writeInput.chapterIntent,
      chapterMemo: writeInput.chapterMemo,
      chapterIntentData: writeInput.chapterIntentData,
      contextPackage: writeInput.contextPackage,
    });
    const reviewedOpening = chapterNumber === 1 && approvedOpening?.trim()
      ? openingBody(approvedOpening, pipelineLang) : "";
    const candidateForPlan = () => candidateFor(lengthSpec,
      book.autonomousLongform ? autonomousRequest : originalRequest ?? externalContext ?? writeInput.chapterIntent, writeInput.chapterMemo);
    let draftCandidate = resumable ?? await candidateForPlan();
    if (book.autonomousLongform && !regeneration) draftCandidate.bindPlan({ ...writeInput });
    const assertApprovedOpening = async (content: string, title: string): Promise<void> => {
      if (reviewedOpening) {
        const body = openingBody(content, pipelineLang);
        if (body !== reviewedOpening && !body.startsWith(reviewedOpening + "\n")) {
          if (!draftCandidate.current()) await draftCandidate.record(content, title);
          throw Object.assign(new Error(this.localize(pipelineLang, {
            zh: "草稿改动了作者认可的开篇，已保留草稿。",
            en: "The draft changed the author-approved opening. The draft was retained.",
          })), { code: "CHAPTER_APPROVED_OPENING_CHANGED", chapterNumber, candidatePreserved: true, pauseProduction: true });
        }
      }
    };
    let reading: SerialReading | undefined;
    let attemptedReading: { content: string; title: string } | undefined;
    const readOnce = async (content: string, title: string, final = false) => {
      if (attemptedReading && (!final || (attemptedReading.content === content && attemptedReading.title === title))) return;
      attemptedReading = { content, title };
      this.logStage(stageLanguage, { zh: "追更读者盲读", en: "reading as a returning reader" });
      try {
        // The worker already guards stalled streams and non-streaming requests.
        // A separate wall-clock limit would cancel a reader still streaming.
        const reader = new ReaderSimulatorAgent(this.agentCtxFor("reader-simulator", bookId));
        const result = await reader.simulateChapter({
          storyTitle: book.title, genre: book.genre, platform: book.platform, language: pipelineLang,
          chapterNumber, chapterContent: content, chapterTitle: title,
          readerMemory: history.items, previousEnding: history.previousEnding,
        });
        reading = { content, title, result };
        return reading;
      } catch (error) {
        this.throwIfOperationAborted();
        const timedOut = error instanceof Error && /timeout|timed out|超时/i.test(error.name + " " + error.message);
        this.logWarn(stageLanguage, timedOut
          ? { zh: "本章盲读超时，继续正常审稿。", en: "Reader timed out. Continuing regular review." }
          : { zh: "本章盲读不可用，继续正常审稿。", en: "Reader unavailable. Continuing regular review." });
      }
    };
    let readerSnapshot: ReturnType<typeof readerCheckpoint> | undefined;
    const snapshotFor = async (content: string, title: string) => {
      if (!attemptedReading) await readOnce(content, title);
      this.throwIfOperationAborted();
      return readerCheckpoint(history, chapterNumber, title, content, pipelineLang, reading);
    };
    const persist = async (result: Omit<Parameters<PipelineRunner["settleAndSaveChapter"]>[0],
      "book" | "bookDir" | "chapterNumber" | "runtimeSnapshot" | "authorityStoryFrame" | "authorityBookRules" |
      "lengthSpec" | "writeInput" | "report" | "regeneration" | "readerSnapshot" | "approvedOpening">) => {
      readerSnapshot ??= await snapshotFor(result.finalContent, result.output.title);
      return this.settleAndSaveChapter({ ...result, book, bookDir, chapterNumber, runtimeSnapshot, authorityStoryFrame,
        readerSnapshot, approvedOpening: reviewedOpening,
        totalUsage: PipelineRunner.addUsage(result.totalUsage, reading?.result.tokenUsage),
        authorityBookRules, lengthSpec, writeInput, report, regeneration });
    };
    // 1. Write chapter
    const writer = new WriterAgent(this.agentCtxFor("writer", bookId));
    report("draft", "running");
    this.logStage(stageLanguage, { zh: "撰写章节草稿", en: "writing chapter draft" });
    const writeDraft = (planCorrection?: string, correctionDraft?: Pick<WriteChapterOutput, "title" | "content">) => writer.writeChapter({
      book,
      bookDir,
      chapterNumber,
      ...writeInput,
      lengthSpec,
      planCorrection,
      ...(chapterNumber === 1 && approvedOpening ? { approvedOpening } : {}),
      candidateDraft: correctionDraft ?? (replanCount > 0 ? undefined : draftCandidate.current()),
      onCandidate:async draft=>draftCandidate.record(draft.content,draft.title),
      ...(wordCount ? { wordCountOverride: lengthSpec.target } : {}),
      ...(temperatureOverride !== undefined ? { temperatureOverride } : {}),
    }).then((draft) => regeneration ? { ...draft, title: regeneration.title } : draft)
      .catch(error=>{const candidate=draftCandidate.current();if(candidate)Object.assign(error,{candidatePreserved:true,candidateLength:candidate.count});throw error;});
    this.throwIfOperationAborted();
    const auditor = new ContinuityAuditor(this.agentCtxFor("auditor", bookId));
    const reviewDraft = (content: string, initialUsage: TokenUsageSummary, priorFindings?: readonly Observation[], publication?: PublicationReview, reviewControl = controlInput()) =>
      chapterStep(["review", PUBLICATION_REVIEW_VERSION, content, priorFindings, publication, reviewControl, writeInput.chapterMemo], () => reviewChapterDraft({
        book: { genre: book.genre },
        bookDir,
        chapterNumber,
        output: { content },
        approvedOpening: reviewedOpening,
        controlInput: reviewControl,
        chapterMemo: writeInput.chapterMemo,
        autonomous: book.autonomousLongform,
        publication,
        priorFindings,
        lengthSpec,
        initialUsage,
        auditor,
        assertNotEmpty: (content) => this.assertChapterContentNotEmpty(content, chapterNumber, "draft generation"),
        addUsage: PipelineRunner.addUsage,
      }));
    const reviewWithReader = async (content: string, title: string, usage: TokenUsageSummary,
      prior?: readonly Observation[], publication?: PublicationReview, control = controlInput()) => {
      const [checked, blind] = await Promise.all([
        reviewDraft(content, usage, prior, publication, control), readOnce(content, title),
      ]);
      this.throwIfOperationAborted();
      return blind ? { ...checked, review: mergeReaderIssues(checked.review, blind, chapterNumber, reviewedOpening) } : checked;
    };
    const planIssues = (review: AuditResult) => review.observations
      .filter((item) => item.code === CHAPTER_PLAN_DEVIATION && item.assessment === "issue")
      .map((item) => item.summary).join("\n");

    // A changed authority requires another review of the saved candidate.
    const previousDraft = draftCandidate.current() ?? pending;
    const savedProgress = editorialState(previousDraft);
    const progress = savedProgress && !restoredInput
      ? { ...savedProgress, prior: [], followUp: false } : savedProgress;
    const finalCheck = async (title: string, original: string, audit: AuditResult, usage: TokenUsageSummary,
      control: ReturnType<typeof controlInput>, writerCount: number, previousChapter?: string, resume?: EditorialState) => {
      await assertApprovedOpening(original, title);
      let content = original;
      let state: EditorialState = resume ?? { writerCount, revisionApplied: false, followUp: false, prior: [] };
      let needsReview = !!resume;
      let baseline: PublicationReview["baseline"];
      try {
        this.throwIfOperationAborted();
        assertChapterLength(content, lengthSpec);
        if (resume) {
          this.logStage(stageLanguage, { zh: "接着复核已保存的候选稿", en: "resuming review of the saved draft" });
        } else {
          await draftCandidate.saveEditorial(content, title, state);
        }
        // Reuse the audit for unchanged prose. Only a cited repair or a resumed draft needs another review.
        for (let pass = 0; ; pass++) {
          this.throwIfOperationAborted();
          const checks = book.autonomousLongform ? publicationChecks(chapterNumber, lengthSpec, content, previousChapter) : undefined;
          if (needsReview) {
            const checked = await reviewDraft(content, usage, state.prior, {
              ...checks?.publication, baseline, polishFollowUp: state.followUp,
              polishComparison: state.polishComparison !== content ? state.polishComparison : undefined,
            }, control);
            this.throwIfOperationAborted();
            usage = checked.totalUsage;
            const notes = audit.observations.filter(item => item.category === "execution" || item.code === "chapter-plan-revision-rejected");
            audit = { ...checked.review, observations: [...checked.review.observations, ...notes] };
          }
          const missing = checks?.missingChecks(audit) ?? [];
          const currentHash = checks?.hash ?? chapterReviewContentHash(content, chapterNumber);
          // Blind read the actual final text. Only the regular auditor receives
          // the previous draft and findings. Never carry a superseded reader note into a repair.
          const blind = !audit.unavailable && !missing.length ? await readOnce(content, title, true) : undefined;
          if (blind) audit = mergeReaderIssues(audit, blind, chapterNumber, reviewedOpening);
          const contentFindings = audit.observations.filter(item => item.category !== "execution");
          if (audit.unavailable || audit.reviewedContentHash !== currentHash || missing.length
            || contentFindings.some(item => item.assessment === "unavailable" || (item.targetHash && item.targetHash !== currentHash))) {
            throw Object.assign(new Error(this.localize(pipelineLang, {
              zh: "正文复核未完成，保留候选稿。" + (missing.join(", ") || audit.summary),
              en: "The final review is incomplete. Candidate kept. " + (missing.join(", ") || audit.summary),
            })), { code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE" });
          }
          await assertApprovedOpening(content, title);
          const issues = contentFindings.filter(item => item.assessment === "issue");
          const advisory = new Set(issues.filter(item => routeChapterReviewFinding(item) === "local"
            && ((!isPublicationBlockingProse(item.code) && item.code !== PROCEDURE_DISPLACES_SCENE)
              || isLockedOpeningProseAdvice(item, content, chapterNumber, reviewedOpening))));
          const remaining = issues.filter(item => !advisory.has(item));
          audit = { ...audit, publicationReviewKey: checks?.publicationReviewKey,
            observations: audit.observations.map(item => advisory.has(item) ? { ...item, assessment: "observation" } : item) };
          const { rank } = publicationIssueRank(remaining, checks?.required ?? []);
          const reviewedState = remaining.length ? { ...state, prior: remaining, followUp: true } : state;
          await draftCandidate.saveEditorial(content, title, reviewedState, rank, audit);
          // Spend the one local pass on blockers first, otherwise on a new
          // broken reply or a uniquely cited obstacle from the final reader.
          const repairIssues = remaining.length ? remaining
            : !state.followUp ? issues.filter(item => (needsReview && item.code === DIALOGUE_REPLY)
              || (blind && item.code === "prose-readability-reader")) : [];
          const targetLines = pass === 0 && repairIssues.length
            ? editorialRepairRanges(content, repairIssues, chapterNumber, reviewedOpening) : undefined;
          if (targetLines) {
            this.throwIfOperationAborted();
            this.logStage(stageLanguage, { zh: "局部修订复核指出的段落", en: "repairing cited passages only" });
            const repair = await withoutExecutionAuthorRequest(() => new ReviserAgent(this.agentCtxFor("reviser", bookId)).reviseChapter(
              bookDir, content, chapterNumber, repairIssues.map(chapterEditFinding), "spot-fix", book.genre, {
                language: pipelineLang, chapterTitle: title, contextPackage: control.contextPackage, lengthSpec,
                targetLines, proseChannel: "text", maxRangeShare: FOCUSED_REPAIR_SHARE,
                instruction: pipelineLang === "zh" ? "只处理复核指出的实质问题，保留其余原文和人物口吻。"
                  : "Fix only the cited blockers. Preserve all other prose and the characters' voices.",
              }));
            usage = PipelineRunner.addUsage(usage, repair.tokenUsage);
            if (!repair.degraded && repair.revisedContent !== content) {
              const next = repair.revisedContent;
              this.assertChapterContentNotEmpty(next, chapterNumber, "focused revision");
              assertChapterLength(next, lengthSpec);
              await assertApprovedOpening(next, title);
              state = { writerCount, revisionApplied: true, prior: repairIssues, followUp: true,
                polishComparison: state.polishComparison ?? content };
              await draftCandidate.saveEditorial(next, title, state);
              baseline = book.autonomousLongform && !substantialChapterEdit(content, next)
                ? chapterReviewBaseline(content, chapterNumber, audit) : undefined;
              content = next;
              needsReview = true;
              continue;
            }
          }
          if (!remaining.length) return { content, audit, usage };
          throw Object.assign(new Error(this.localize(pipelineLang, {
            zh: `第${chapterNumber}章复核后仍有未解决的问题，已保留候选稿。\n`,
            en: `Chapter ${chapterNumber} still has unresolved issues after review. Candidate kept.\n`,
          }) + remaining.map(item => item.summary).join("\n")), { code: "CHAPTER_QUALITY_UNRESOLVED", observations: remaining });
        }
      } catch (error) {
        this.throwIfOperationAborted();
        // Changed source inputs invalidate the old review, but the saved draft is still on disk.
        const candidate = draftCandidate.current() ?? (resume ? previousDraft : undefined);
        if (candidate && error instanceof Error && error.name !== "AbortError") Object.assign(error, {
          candidatePreserved: true, candidateLength: candidate.count, pauseProduction: true,
        });
        throw error;
      }
    };

    if (book.autonomousLongform) {
      const draftInput: WriteChapterInput = { book, bookDir, chapterNumber, ...writeInput, lengthSpec, temperatureOverride,
        ...(chapterNumber === 1 && approvedOpening ? { approvedOpening } : {}) };
      const resumed = previousDraft;
      const candidateDraft = resumed && { title: resumed.title, content: resumed.content };
      const resumeBody = reviewedOpening && resumed ? openingBody(resumed.content, pipelineLang) : "";
      const repairOpening = !!reviewedOpening && !!resumed && resumeBody !== reviewedOpening && !resumeBody.startsWith(reviewedOpening + "\n");
      let awaitingOpeningReview = repairOpening;
      const reducedControlInput = controlInput();
      const baselineContext = reducedControlInput.contextPackage;
      const previousChapter = chapterNumber > 1 ? await this.readChapterContent(bookDir, chapterNumber - 1) : undefined;
      reducedControlInput.contextPackage = { ...baselineContext, selectedContext: [
        ...baselineContext.selectedContext,
        { source: "story/book_rules.md", excerpt: authorityBookRules, reason: "Locked book rules", protection: "protected" },
        { source: "story/outline/story_frame.md", excerpt: authorityStoryFrame, reason: "Long arc and explicit anchors", protection: "protected" },
      ] };
      const protectedContext = reducedControlInput.contextPackage;
      try {
        const planner = new PlannerAgent(this.agentCtxFor("planner", bookId));
        let repairPlanningUsage: TokenUsageSummary | undefined;
        let revisedContent: string | undefined;
        const acceptedChecks = acceptedDraft && publicationChecks(chapterNumber, lengthSpec, acceptedDraft.content, previousChapter);
        const resumedAcceptance = restoredInput && !repairOpening && acceptedDraft && acceptedChecks
          && acceptedDraft.review.publicationReviewKey === acceptedChecks.publicationReviewKey
          && !acceptedChecks.missingChecks(acceptedDraft.review).length ? acceptedDraft : undefined;
        if (resumedAcceptance) {
          recordExecutionEvidence("chapter-candidate-resumed", { chapterNumber, stage: "accepted",
            reviewedContentHash: resumedAcceptance.review.reviewedContentHash });
          this.logStage(stageLanguage, { zh: "复用已通过终检的候选稿，跳过规划、写稿和审稿",
            en: "reusing the candidate that passed the final check; skipping planning, drafting and review" });
          for (const stage of ["draft", "review", "final-check"] as const) report(stage, "completed");
        }
        const resumeEdit = progress && !repairOpening && resumed ? progress : undefined;
        const result = resumedAcceptance ? {
          draft: { title: resumedAcceptance.title, content: resumedAcceptance.content },
          audit: resumedAcceptance.review as AuditResult, writerCount: resumedAcceptance.writerCount,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        } : resumeEdit && resumed ? {
          draft: { title: resumed.title!, content: resumed.content }, writerCount: resumeEdit.writerCount,
          audit: { summary: "", observations: [] } as AuditResult,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        } : await produceAutonomousChapter({
          chapter: chapterNumber, length: lengthSpec, signal: this.currentAbortSignal(),
          resumedReview: restoredInput && !repairOpening ? resumed?.review : undefined, previousChapter, approvedOpening: reviewedOpening,
          initial: async () => {
            if (repairOpening && candidateDraft && !draftCandidate.current()) {
              // Bind the new opening to the existing prose before attempting a replacement.
              await draftCandidate.record(candidateDraft.content, candidateDraft.title);
            }
            const draft = await writer.draftChapter({ ...draftInput, candidateDraft,
              planCorrection: repairOpening ? this.localize(pipelineLang, {
                zh: "逐字恢复已认可的开篇，接好后文，保留其余正文，不重复开篇事件。",
                en: "Restore the approved opening verbatim. Connect it to the existing prose without replaying events or changing unrelated passages.",
              }) : undefined,
              onCandidate: repairOpening ? undefined : draft => draftCandidate.record(draft.content, draft.title) });
            if (repairOpening) await assertApprovedOpening(draft.content, draft.title);
            return regeneration ? { ...draft, title: regeneration.title } : draft;
          },
          extend: (draft, minimum, maximum) => writer.continueChapter(draftInput, draft, minimum, maximum),
          review: async (content, publication, prior, title) => {
            report("draft", "completed");
            report(prior ? "final-check" : "review", "running");
            const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
            return (title === undefined ? await reviewDraft(content, usage, prior, publication, reducedControlInput)
              : await reviewWithReader(content, title, usage, prior, publication, reducedControlInput)).review;
          },
          revise: async (draft, issues, targetText, targetLines) => {
            report("review", "completed");
            report("cleanup", "running");
            const problems = issues.map(item => item.summary).join("\n");
            let instruction = pipelineLang === "en"
              ? "Read the full scene before repairing the cited passage. Keep the actions, reactions and lived details that make the outcome matter. Preserve facts and surrounding prose."
              : "先读完整场，只修审稿指出的问题。结果写轻了，从已有铺垫里找他此刻最在意的事，放在他顾得上反应的地方。节奏太赶，收短挤占篇幅的例行过程，给关键选择和后果留地方。对白生硬，按双方交情和各自目的只改失真的那几句。删重复解释时留下原有的笑点、小算盘和有温度的交流。不要套用同一套惊讶反应，不添身世、往事或新冲突。保留事实、作者口吻和范围外正文。";
            const lengthFinding = issues.find(item => item.code === CHAPTER_LENGTH_FIT);
            if (lengthFinding) instruction += "\n" + (pipelineLang === "en"
              ? "Condense the repetitive material identified below. Keep consequential choices and earned reactions explicit."
              : "压缩下方指出的重复过程，保留真正影响选择的动作、结果和人物反应。");
            if (issues.some(item => item.code === "story-structure" || item.code === "chapter-outcome")) {
              const memo = await planner.planChapterMemo({ chapterNumber, book, contextPackage: protectedContext,
                currentInstruction: [instruction, problems, draft.content].join("\n\n"), lengthSpec, autonomous: true, language: pipelineLang,
                onUsage: usage => { repairPlanningUsage = usage; },
              });
              instruction += "\n\n" + memo.body;
            }
            // Repair only the passages the review actually cited. The wider bounding
            // box used to sweep untouched exchanges into the rewrite.
            const editScope = targetLines?.length ? { targetLines } : { targetText };
            let revised: { revisedContent: string; tokenUsage?: TokenUsageSummary; degraded?: string };
            try {
              // The author asked for the chapter; this repair is the host's own step. Handed "写下一章" as its
              // authority, the reviser wrote the next chapter instead of the replacement passages.
              revised = await withoutExecutionAuthorRequest(() => new ReviserAgent(this.agentCtxFor("reviser", bookId)).reviseChapter(
                bookDir, draft.content, chapterNumber, issues, "spot-fix", book.genre, {
                  language: pipelineLang, chapterTitle: draft.title, instruction, ...editScope, contextPackage: protectedContext,
                  // The chapter's own bounds still govern a focused repair.
                  lengthSpec, proseChannel: "text",
                  // The chapter stays its writer's: only a finding that needs the scenes replanned may take most of it.
                  ...(issues.some(item => item.code === "story-structure") ? {} : { maxRangeShare: FOCUSED_REPAIR_SHARE }),
                },
              ));
            } catch (error) {
              // A focused revision that cannot run must not throw away a draft that already passed review.
              this.throwIfOperationAborted();
              if (error instanceof Error && error.name === "AbortError") throw error;
              const reason = error instanceof Error ? error.message : String(error);
              const summary = this.localize(pipelineLang, {
                zh: `定点修订不可用，保留已通过复核的草稿：${reason}`,
                en: `Focused revision unavailable; the reviewed draft was kept: ${reason}`,
              });
              recordExecutionEvidence("worker-result-invalid", { worker: "reviser", stage: "publication-revise", chapterNumber, reason });
              this.logWarn(stageLanguage, { zh: summary, en: summary });
              report("cleanup", "unavailable");
              return { revisedContent: draft.content, unavailable: summary, unavailableCause: error };
            }
            if (revised.degraded) {
              const summary = this.localize(pipelineLang, {
                zh: `定点修订只完成了一部分，其余保留原文：${revised.degraded}`,
                en: `Focused revision applied only in part; the rest kept its original text: ${revised.degraded}`,
              });
              recordExecutionEvidence("worker-result-invalid", { worker: "reviser", stage: "publication-revise", chapterNumber, reason: revised.degraded });
              this.logWarn(stageLanguage, { zh: summary, en: summary });
              report("cleanup", "unavailable");
              return { revisedContent: revised.revisedContent, tokenUsage: revised.tokenUsage, unavailable: summary };
            }
            report("cleanup", "completed");
            if (revised.revisedContent !== draft.content) revisedContent = revised.revisedContent;
            return revised;
          },
          record: async (draft, rank, audit) => {
            // An opening-only response or a partial extension must not displace the
            // manuscript if continuation or review fails. The old rank is invalid
            // for a different opening, so replace it on the first complete audit.
            if (awaitingOpeningReview && !audit) return;
            if (awaitingOpeningReview) await assertApprovedOpening(draft.content, draft.title);
            await draftCandidate.record(draft.content, draft.title, rank, audit, awaitingOpeningReview);
            awaitingOpeningReview = false;
          },
          addUsage: PipelineRunner.addUsage,
        });
        let revisionApplied: boolean;
        if (resumedAcceptance) {
          revisionApplied = resumedAcceptance.revisionApplied;
          const saved = resumedAcceptance.readerSnapshot;
          if (saved?.chapter === chapterNumber && saved.lineage === readerCheckpoint(history, chapterNumber,
            result.draft.title, result.draft.content, pipelineLang).lineage) readerSnapshot = saved;
        } else {
          report("review", "completed");
          if (revisedContent !== undefined && revisedContent !== result.draft.content) report("cleanup", "reverted");
          report("final-check", "running");
          const edited = await finalCheck(result.draft.title, result.draft.content, result.audit, result.usage, reducedControlInput, result.writerCount, previousChapter, resumeEdit);
          report("final-check", "completed");
          revisionApplied = !!resumeEdit?.revisionApplied || edited.content !== result.draft.content || revisedContent === result.draft.content
            || result.writerCount !== countChapterLength(result.draft.content, lengthSpec.countingMode);
          result.draft = { ...result.draft, content: edited.content };
          result.audit = edited.audit;
          result.usage = edited.usage;
          // Checkpoint before the remaining model steps: their failure resumes here, not from planning.
          readerSnapshot = await snapshotFor(result.draft.content, result.draft.title);
          await draftCandidate.accept(result.draft, result.audit, { writerCount: result.writerCount, revisionApplied, readerSnapshot, writeInput: { ...writeInput } })
            .catch(error => this.logWarn(stageLanguage, {
              zh: "已通过终检的候选稿未能记录检查点：" + String(error),
              en: "Could not checkpoint the candidate that passed the final check: " + String(error),
            }));
        }
        const reconciliation = {
          chapterNumber, content: result.draft.content, memo: writeInput.chapterMemo,
          context: baselineContext, storyFrame: authorityStoryFrame, bookRules: authorityBookRules,
          pendingHooks: runtimeSnapshot.hooks.hooks,
        };
        const { plan, usage } = await chapterStep(["reconcile", reconciliation],
          () => planner.reconcileProductionPlan(reconciliation)).catch(error => {
          const candidate = draftCandidate.current();
          const upstream = error?.code === "MODEL_UPSTREAM_ERROR";
          if ((upstream || error?.code === "MODEL_EMPTY_RESPONSE") && candidate?.accepted && candidate.content === result.draft.content) {
            const citing = error.resultTool === "submit_event_citations";
            error.message = this.localize(pipelineLang, {
              zh: `第${chapterNumber}章已通过终检，已保留 ${candidate.count} 字候选稿。${citing ? "核对事件原文引用" : "同步剧情进度"}时${upstream ? "模型服务重试后仍报错（upstream_error）" : "模型连续返回空内容"}。继续写本章可从这里重试。`,
              en: `Chapter ${chapterNumber} passed the final check. The candidate was saved. ${upstream ? "The provider failed after retries (upstream_error)" : "The model returned no result"} while ${citing ? "checking event citations" : "updating story progress"}. Resume this chapter to retry.`,
            });
          }
          throw error;
        });
        const settlement = { ...draftInput, title: result.draft.title,
          content: result.draft.content, contextPackage: protectedContext, baselineSnapshot: runtimeSnapshot };
        const settled = await chapterStep(["settle", result.draft.title, result.draft.content, protectedContext],
          () => writer.settleChapterState(settlement));
        const usageWithPlan = PipelineRunner.addUsage(PipelineRunner.addUsage(result.usage, usage), repairPlanningUsage);
        const saved = await persist({ output: settled, finalContent: result.draft.content, auditResult: result.audit,
          writerCount: result.writerCount, totalUsage: PipelineRunner.addUsage(usageWithPlan, settled.tokenUsage),
          draftCandidate, productionPlan: plan, reducedControlInput,
          revisionApplied });
        return saved;
      } catch (error) {
        const candidate = draftCandidate.current();
        if (candidate && error instanceof Error) {
          Object.assign(error, { candidatePreserved: true, candidateLength: candidate.count, pauseProduction: true });
          const failure = error as Error & { code?: string; resultTool?: string };
          if (candidate.accepted && failure.code === "MODEL_TOOL_ARGUMENTS_INVALID" && failure.resultTool === "submit_runtime_state_delta") {
            error.message = this.localize(pipelineLang, {
              zh: `第${chapterNumber}章同步剧情状态时，模型返回的数据格式有误。已保留通过终检的 ${candidate.count} 字正文。继续写本章可从剧情状态同步重试。`,
              en: `Chapter ${chapterNumber} received invalid story state data. The approved draft was saved. Continue this chapter to retry state synchronization.`,
            });
          }
        }
        throw error;
      }
    }

    if (progress && previousDraft?.title) {
      const { title, content } = previousDraft;
      const control = controlInput();
      report("draft", "completed");
      report("review", "completed");
      report("final-check", "running");
      const edited = await finalCheck(title, content, { summary: "", observations: [] },
        { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, control, progress.writerCount, undefined, progress);
      report("final-check", "completed");
      const settled = await writer.settleChapterState({ book, bookDir, chapterNumber, title, content: edited.content,
        chapterIntent: writeInput.chapterIntent, contextPackage: control.contextPackage });
      return persist({ output: settled, finalContent: edited.content, auditResult: edited.audit,
        writerCount: progress.writerCount, totalUsage: PipelineRunner.addUsage(edited.usage, settled.tokenUsage),
        draftCandidate, reducedControlInput: control, revisionApplied: progress.revisionApplied || edited.content !== content });
    }

    const qualityFailure = async (content: string, title: string, findings: readonly Observation[]) => {
      await draftCandidate.record(content, title);
      const detail = findings.map((finding) => finding.summary).join("\n");
      throw Object.assign(new Error(this.localize(pipelineLang, {
        zh: `第${chapterNumber}章仍有需要解决的审稿问题，已保留草稿。\n${detail}`,
        en: `Chapter ${chapterNumber} still has unresolved review findings. The draft was retained.\n${detail}`,
      })), { code: "CHAPTER_QUALITY_UNRESOLVED", chapterNumber, candidatePreserved: true, observations: findings });
    };
    const currentStructuralFindings = (content: string, review: AuditResult) => {
      return selectStructuralReviewIssues(content, chapterNumber, review);
    };
    const chapterStructureFindings = (content: string, review: AuditResult) =>
      currentStructuralFindings(content, review).filter((finding) => finding.code === CHAPTER_STRUCTURE_ISSUE);
    let totalUsage: TokenUsageSummary = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let output: WriteChapterOutput;
    let writerCount: number;
    let auditResult: AuditResult;
    let finalContent: string;
    let firstDraftContent: string | undefined;
    let firstDraftLengthRepair = false;
    while (true) {
      output = await writeDraft().catch(async (error) => {
        if (error?.code !== "CHAPTER_PLAN_CONFLICT" || !await replan(error.message)) throw error;
        return writeDraft();
      });
      if (firstDraftContent === undefined) {
        firstDraftContent = output.content;
        firstDraftLengthRepair = Boolean(output.draftRepairApplied);
      }
      this.throwIfOperationAborted();
      report("draft", "completed");
      report("review", "running");
      totalUsage = PipelineRunner.addUsage(totalUsage, output.tokenUsage);
      this.logStage(stageLanguage, { zh: "核对正文与本章章纲", en: "checking the draft against the chapter plan" });
      let reviewResult = await reviewWithReader(output.content, output.title, totalUsage);
      this.throwIfOperationAborted();
      let structural = chapterStructureFindings(reviewResult.content, reviewResult.review);
      totalUsage = reviewResult.totalUsage;
      if (structural.length && await replan(structural.map((finding) => finding.summary).join("\n"))) {
        continue;
      }
      if (structural.length) await qualityFailure(reviewResult.content, output.title, structural);
      const correction = planIssues(reviewResult.review);
      if (correction) {
        this.logStage(stageLanguage, { zh: "正文偏离本章章纲，按原章纲重写一次", en: "rewriting the draft once to follow the chapter plan" });
        report("draft-revision", "running");
        try {
          output = await writeDraft(correction, output);
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "CHAPTER_PLAN_CONFLICT"
            || !await replan(error.message)) throw error;
          continue;
        }
        report("draft-revision", "completed");
        this.throwIfOperationAborted();
        totalUsage = PipelineRunner.addUsage(reviewResult.totalUsage, output.tokenUsage);
        reviewResult = await reviewDraft(output.content, totalUsage);
        this.throwIfOperationAborted();
      }
      const unresolved = planIssues(reviewResult.review);
      if (unresolved || reviewResult.review.unavailable) {
        const detail = unresolved || reviewResult.review.observations[0]?.summary || reviewResult.review.summary;
        await draftCandidate.record(reviewResult.content, output.title);
        const candidate = draftCandidate.current();
        const message = this.localize(pipelineLang, {
          zh: `第${chapterNumber}章未能通过章纲核对，已保留可重试的草稿。\n${detail}`,
          en: `Chapter ${chapterNumber} did not pass the plan check. Its draft was retained for retry.\n${detail}`,
        });
        throw Object.assign(new Error(message), {
          code: unresolved ? "CHAPTER_PLAN_DEVIATION" : "CHAPTER_PLAN_REVIEW_UNAVAILABLE",
          ...(candidate ? { candidatePreserved: true, candidateLength: candidate.count } : {}),
        });
      }
      structural = chapterStructureFindings(reviewResult.content, reviewResult.review);
      totalUsage = reviewResult.totalUsage;
      if (structural.length && await replan(structural.map((finding) => finding.summary).join("\n"))) continue;
      if (structural.length) await qualityFailure(reviewResult.content, output.title, structural);
      report("review", "completed");

      const reducedControlInput = controlInput();
      writerCount = countChapterLength(output.content, lengthSpec.countingMode);
      totalUsage = reviewResult.totalUsage;
      finalContent = reviewResult.content;
      auditResult = reviewResult.review;

      this.throwIfOperationAborted();
      report("cleanup", "running");
      const { findings: cleanupFindings, targetLines: cleanupLines, cleanupQuotes, restructureScenes } =
        selectChapterCleanupTargets(finalContent, chapterNumber, auditResult);
      if (!cleanupLines.length) {
        report("cleanup", "unchanged");
      } else {
        this.logStage(stageLanguage, { zh: "定点修顺正文", en: "fixing cited prose issues" });
        try {
          // One instruction that follows the Work's voice; the samples themselves
          // arrive through the reviser's worker context.
          const cleanupInstruction = this.localize(pipelineLang, {
            zh: "先读完整场，只修引用指出的问题。让动作、发现和结果接得上，留住人物在意的事、说话口气和有效的生活细节。重复解释或与眼下无关的例行过程可以合并或略去。章尾按这一场该停的地方自然收住，不为了留期待硬加悬念。不要把人物的真实反应改写成理性总结，也不要为压缩篇幅删掉有温度的交流。每个人按自己原本的说话口气写，不为了显得稳妥或补齐过场手续把文字改平、改臃肿。保留已定事件与必要事实，按全章上下限核对。",
            en: "Read the whole scene and fix the cited problems. Connect action, discovery and result, keeping the character's concerns, voice and effective lived details. Merge or cut explanations the scene already makes clear and routine that belongs offstage. If the edit reaches the ending, keep the change or the specific question it opens. Do not turn a real reaction into a rational summary, and do not delete warm exchanges to save space. Keep the lived, sparring quality of dialogue and the crispness of a payoff; never flatten or bloat the prose just to look safe or to restore routine formalities. Preserve established events and necessary facts, within the chapter length range.",
          });
          const sceneInstruction = restructureScenes ? this.localize(pipelineLang, {
            zh: "只在审稿指出结构问题的场景里重排，围绕影响结果的选择来写。其余引用只按各自的局部问题改。保留作者规定的事件顺序及场景外正文。",
            en: "Restructure the complete scene only where the review cites a structural issue. Keep the other edits local to their cited prose problems. Preserve the author's event order and the prose outside the cited passages.",
          }) : "";
          const revisionInstruction = [sceneInstruction, cleanupInstruction].filter(Boolean).join("\n");
          const reviser = new ReviserAgent(this.agentCtxFor("reviser", bookId));
          const deslop = await reviser.reviseChapter(bookDir, finalContent, chapterNumber, cleanupFindings, "spot-fix", book.genre, {
            language: pipelineLang,
            chapterTitle: output.title,
            revisionPlan: { sharedDecisions: revisionInstruction, targetLines: cleanupLines },
            cleanupQuotes,
            contextPackage: {
              ...reducedControlInput.contextPackage,
              selectedContext: [...reducedControlInput.contextPackage.selectedContext, {
                source: "pipeline:semantic-prose-cleanup",
                reason: "Post-review semantic prose cleanup",
                protection: "protected",
                excerpt: revisionInstruction,
              }],
            },
            lengthSpec,
            proseChannel: "text",
          });
          totalUsage = PipelineRunner.addUsage(totalUsage, deslop.tokenUsage);
          this.assertChapterContentNotEmpty(deslop.revisedContent, chapterNumber, "semantic prose cleanup");
          this.throwIfOperationAborted();
          report("cleanup", deslop.revisedContent === finalContent ? "unchanged" : "completed");
          finalContent = deslop.revisedContent;
        } catch (error) {
          this.throwIfOperationAborted();
          if (error instanceof Error && error.name === "AbortError") throw error;
          const reason = error instanceof Error ? error.message : String(error);
          const summary = this.localize(pipelineLang, {
            zh: `局部去 AI 味流程不可用，保留原稿：${reason}`,
            en: `Focused prose cleanup unavailable; the original draft was kept: ${reason}`,
          });
          auditResult = { ...auditResult, observations: [...auditResult.observations, {
            code: "deslop-unavailable", category: "execution", assessment: "unavailable", summary, evidence: [],
          }] };
          this.logWarn(stageLanguage, { zh: summary, en: summary });
          report("cleanup", "unavailable");
        }
      }

      this.throwIfOperationAborted();
      report("final-check", "running");
      const cleanupChanged = finalContent !== reviewResult.content;
      if (cleanupChanged) {
        const revised = await reviewDraft(finalContent, totalUsage);
        this.throwIfOperationAborted();
        totalUsage = revised.totalUsage;
        const mismatch = planIssues(revised.review);
        const rejectCleanup = Boolean(mismatch || revised.review.unavailable
          || (cleanupFindings.some(item => item.code === "prose-readability-reader")
            && currentStructuralFindings(finalContent, revised.review).length));
        if (rejectCleanup) {
          finalContent = reviewResult.content;
          const summary = this.localize(pipelineLang, {
            zh: "润色后的正文未能通过章纲核对，已保留通过核对的原稿。",
            en: "The revision did not pass the plan check. The verified draft was kept.",
          });
          auditResult = { ...reviewResult.review, observations: [...reviewResult.review.observations, {
            code: "chapter-plan-revision-rejected", category: "quality", assessment: "observation", summary, evidence: [],
          }] };
        } else {
          const executionNotes = auditResult.observations.filter((finding) => finding.category === "execution");
          auditResult = { ...revised.review, observations: [...revised.review.observations, ...executionNotes] };
        }
      }
      const unresolvedStructure = currentStructuralFindings(finalContent, auditResult);
      const unresolvedChapter = unresolvedStructure.filter((finding) => finding.code === CHAPTER_STRUCTURE_ISSUE);
      if (unresolvedChapter.length && await replan(unresolvedChapter.map((finding) => finding.summary).join("\n"))) continue;
      if (unresolvedStructure.length) await qualityFailure(finalContent, output.title, unresolvedStructure);
      const reverted = cleanupChanged && finalContent === reviewResult.content;
      const edited = await finalCheck(output.title, finalContent, auditResult, totalUsage, reducedControlInput, writerCount);
      report("final-check", reverted ? "reverted" : "completed");
      finalContent = edited.content;
      auditResult = edited.audit;
      totalUsage = edited.usage;
      break;
    }
    const reducedControlInput = controlInput();

    return persist({ output, finalContent, auditResult, writerCount, totalUsage, draftCandidate, reducedControlInput,
      revisionApplied: firstDraftLengthRepair || Boolean(output.draftRepairApplied) || finalContent !== firstDraftContent });
  }

  private async settleAndSaveChapter(params: {
    book: BookConfig; bookDir: string; chapterNumber: number;
    runtimeSnapshot: Awaited<ReturnType<typeof loadRuntimeStateSnapshot>>;
    authorityStoryFrame: string; authorityBookRules: string;
    reducedControlInput: { chapterIntent: string; contextPackage: ContextPackage };
    lengthSpec: LengthSpec;
    writeInput: Awaited<ReturnType<PipelineRunner["prepareWriteInput"]>>;
    report: (stage: ChapterProductionStage, status: ChapterProductionStageStatus) => void;
    output: WriteChapterOutput; finalContent: string; auditResult: AuditResult;
    approvedOpening: string;
    writerCount: number; totalUsage: TokenUsageSummary;
    draftCandidate: Awaited<ReturnType<typeof chapterRevisionCandidate>>;
    productionPlan?: ProductionPlan;
    readerSnapshot: ReturnType<typeof readerCheckpoint>;
    regeneration?: { state: StateManager };
    revisionApplied: boolean;
  }): Promise<ChapterPipelineResult> {
    const { book, bookDir, chapterNumber, runtimeSnapshot, authorityStoryFrame, authorityBookRules, reducedControlInput,
      lengthSpec, writeInput, report, output, finalContent, writerCount, totalUsage, draftCandidate, productionPlan, regeneration, revisionApplied } = params;
    let { auditResult } = params;
    const bookId = book.id;
    const pipelineLang = book.language;
    const stageLanguage = await this.resolveBookLanguage(book);
    const writer = new WriterAgent(this.agentCtxFor("writer", bookId));
    // 4. Save the final chapter and truth files from a single persistence source
    // If settlement or chapter persistence fails, retry from the exact prose that passed review.
    await draftCandidate.record(finalContent, output.title);
    const retainDraftOnFailure = (error: unknown): never => {
      this.throwIfOperationAborted();
      const candidate = draftCandidate.current();
      if (candidate && error instanceof Error && error.name !== "AbortError") {
        Object.assign(error, { candidatePreserved: true, candidateLength: candidate.count });
      }
      throw error;
    };
    report("save", "running");
    this.logStage(stageLanguage, { zh: "落盘最终章节", en: "persisting final chapter" });
    this.logStage(stageLanguage, { zh: "生成最终真相文件", en: "rebuilding final truth files" });
    let persistenceOutput = await this.buildPersistenceOutput(
      bookId,
      book,
      bookDir,
      chapterNumber,
      output,
      finalContent,
      lengthSpec.countingMode,
      reducedControlInput,
    ).catch(retainDraftOnFailure);
    const finalWordCount = countChapterLength(finalContent, lengthSpec.countingMode);
    const postRevisionCount = finalContent === output.content && finalWordCount === writerCount ? 0 : finalWordCount;
    const lengthTelemetry = this.buildLengthTelemetry({
      lengthSpec,
      writerCount,
      postReviseCount: postRevisionCount,
      finalCount: finalWordCount,
      repairApplied: finalWordCount !== writerCount || finalContent !== output.content,
    });

    // 4.1 Validate settler output before writing
    this.logStage(stageLanguage, { zh: "校验真相文件变更", en: "validating truth file updates" });
    const oldState = renderCurrentStateProjection(runtimeSnapshot.currentState, pipelineLang);
    const oldHooks = renderHooksProjection(runtimeSnapshot.hooks, pipelineLang);
    const authorityChapterSummaries = renderChapterSummariesProjection(runtimeSnapshot.chapterSummaries, pipelineLang);
    const validator = new StateValidatorAgent(this.agentCtxFor("state-validator", bookId));
    const truthValidation = await validateChapterTruthPersistence({
      writer,
      validator,
      book,
      bookDir,
      chapterNumber,
      title: persistenceOutput.title,
      content: finalContent,
      persistenceOutput,
      previousTruth: {
        oldState,
        oldHooks,
        snapshot:runtimeSnapshot,
      },
      authorityContext: {
        storyFrame: authorityStoryFrame,
        bookRules: authorityBookRules,
        chapterSummaries: authorityChapterSummaries,
      },
      reducedControlInput,
      language: pipelineLang,
      logWarn: (message) => this.logWarn(pipelineLang, message),
      logger: this.config.logger,
    }).catch(retainDraftOnFailure);
    persistenceOutput = truthValidation.persistenceOutput;
    if (book.autonomousLongform && (!persistenceOutput.runtimeStateApplied || !truthValidation.validation.consistent || truthValidation.validation.reconciliationRequired)) {
      const detail = truthValidation.validation.observations.map(item => item.summary).join("\n");
      throw Object.assign(new Error(detail || "The reviewed prose could not be reconciled with the story state."), {
        code: truthValidation.validation.failureCode ?? "STATE_PROJECTION_UNRESOLVED", pauseProduction: true,
      });
    }
    if (!truthValidation.validation.consistent || truthValidation.validation.reconciliationRequired) {
      auditResult = {
        ...auditResult,
        observations: [
          ...auditResult.observations,
          ...(truthValidation.validation.observations.length > 0
            ? truthValidation.validation.observations
            : [unresolvedStateObservation(pipelineLang)]),
        ],
      };
    }
    if (productionPlan?.hookUpdates?.length) {
      const updates = new Map(productionPlan.hookUpdates.map(item => [item.hookId, item.expectedPayoff]));
      const snapshot = persistenceOutput.runtimeStateSnapshot;
      const hooks = { hooks: snapshot.hooks.hooks.map(hook => {
        const expectedPayoff = updates.get(hook.hookId);
        return expectedPayoff && hook.status !== "resolved" && hook.status !== "superseded" ? { ...hook, expectedPayoff } : hook;
      }) };
      persistenceOutput = { ...persistenceOutput, runtimeStateSnapshot: { ...snapshot, hooks },
        updatedHooks: renderHooksProjection(hooks, pipelineLang) };
    }
    this.throwIfOperationAborted();
    // Measured on the draft that is kept; reported, never applied.
    auditResult = {
      ...auditResult,
      observations: [
        ...auditResult.observations,
        ...proseLintObservations(finalContent, pipelineLang, `chapter-${chapterNumber}`, auditResult.observations, { approvedOpening: params.approvedOpening }),
      ],
    };

    const pendingStateProjection: ChapterMeta["pendingStateProjection"] = persistenceOutput.runtimeStateApplied ? undefined : {
      status:"degraded", missingStages:["state-projection"], lastAppliedChapter:persistenceOutput.runtimeStateSnapshot.manifest.lastAppliedChapter,
      code:truthValidation.validation.failureCode ?? "STATE_PROJECTION_UNRESOLVED",
    };
    const extraWrites = [{
      relativePath: readerPath(chapterNumber), content: JSON.stringify(params.readerSnapshot, null, 2) + "\n",
    }];
    if (productionPlan) {
      extraWrites.push({
        relativePath: productionPlanPath(chapterNumber), content: JSON.stringify({
          ...productionPlan, stateHash: productionStateHash(persistenceOutput.runtimeStateSnapshot),
        }, null, 2) + "\n",
      });
      if (book.status === "outlining" || productionPlan.concludesWork) {
        extraWrites.push({ relativePath: "book.json", content: JSON.stringify({ ...book,
          status: productionPlan.concludesWork ? "completed" : "active", updatedAt: new Date().toISOString(),
        }, null, 2) + "\n" });
      }
    }
    await persistChapterArtifacts({
      pendingStateProjection, chapterNumber,
      chapterTitle: persistenceOutput.title,
      auditResult,
      ...(productionPlan ? { productionSources: { authorRequest: currentExecutionAuthorRequest()?.trim() || undefined,
        workingPlan: "model-proposal" as const, review: "automatic-review" as const } } : {}),
      finalWordCount,
      lengthTelemetry,
      lengthSpec,
      tokenUsage: totalUsage,
      loadChapterIndex: () => (regeneration?.state ?? this.state).loadChapterIndex(bookId),
      saveChapter: (index) => writer.saveChapter(bookDir, persistenceOutput, pipelineLang, index, extraWrites, productionPlan && !regeneration ? async files => {
        const source = relative(this.config.projectRoot, bookDir);
        await syncWorkSourceArtifacts({ projectRoot: this.config.projectRoot, workId: bookId, accept: true,
          writes: files.writes.map(entry => ({ ...entry, relativePath: join(source, entry.relativePath) })),
          deletes: (files.deletes ?? []).map(path => join(source, path)),
        });
      } : undefined),
      markBookActiveIfNeeded: () => productionPlan || regeneration ? Promise.resolve() : this.markBookActiveIfNeeded(bookId),
    });
    if (!regeneration) this.queuePhoneReaderSync(bookId);
    if (!regeneration) await draftCandidate.complete().catch(error => this.logWarn(stageLanguage, {
      zh: "章节已提交，旧候选清理失败：" + String(error),
      en: "The chapter was committed; candidate cleanup failed: " + String(error),
    }));

    // 6. Send notification
    if (!regeneration && this.config.notifyChannels && this.config.notifyChannels.length > 0) {
      const chapterLength = formatLengthCount(finalWordCount, lengthSpec.countingMode);
      await dispatchNotification(this.config.notifyChannels, {
        title: `${book.title} 第${chapterNumber}章`,
        body: [
          `**${persistenceOutput.title}** | ${chapterLength}`,
          auditResult.summary,
          ...auditResult.observations.map((observation) => `- ${observation.code}: ${observation.summary}`),
        ]
          .filter(Boolean)
          .join("\n"),
      });
    }

    if (!regeneration) await this.emitWebhook("pipeline-complete", bookId, chapterNumber, {
      title: persistenceOutput.title,
      wordCount: finalWordCount,
      observationCount: auditResult.observations.length,
    });

    return {
      ...(pendingStateProjection ? {pendingStateProjection} : {}),
      ...(productionPlan?.concludesWork ? { workCompleted: true } : {}),
      chapterNumber,
      title: persistenceOutput.title,
      wordCount: finalWordCount,
      review: auditResult,
      revisionApplied,
      lengthTelemetry,
      ...(chapterLengthDelivery(finalWordCount,lengthSpec)?{delivery:chapterLengthDelivery(finalWordCount,lengthSpec)}:{}),
      tokenUsage: totalUsage,
      ...(writeInput.contextTrace ? { contextTrace: writeInput.contextTrace } : {}),
    };
  }

  private async _resyncChapterArtifactsLocked(
    bookId: string,
    chapterNumber?: number,
    options: { readonly allowNewHooks?: boolean } = {},
  ): Promise<RebuiltChapterState> {
    const book = await this.state.loadBookConfig(bookId);
    const bookDir = this.state.bookDir(bookId);
    const stageLanguage = await this.resolveBookLanguage(book);
    const index = [...(await this.state.loadChapterIndex(bookId))];
    if (index.length === 0) {
      throw new Error(`Book "${bookId}" has no persisted chapters to sync.`);
    }

    const latest = Math.max(...index.map(c => c.number));
    const live = await loadRuntimeStateSnapshot(bookDir);
    const firstPending = await firstPendingChapterProjection(bookDir, index, live);
    const target = chapterNumber ?? firstPending ?? latest;
    const targetMeta = index.find(c => c.number === target);
    if (!targetMeta) throw Object.assign(new Error(`Chapter ${target} is absent from the saved book.`),{code:"CHAPTER_NOT_FOUND",chapterNumber:target});
    const first = Math.min(target, firstPending ?? target);
    const writer = new WriterAgent(this.agentCtxFor("writer", bookId));
    const validator = new StateValidatorAgent(this.agentCtxFor("state-validator", bookId));
    const [storyFrame, bookRules] = await Promise.all([
      readStoryFrame(bookDir).then(productionAuthority),
      readFile(join(bookDir, "story", "book_rules.md"), "utf8").then(productionAuthority),
    ]);
    this.logStage(stageLanguage,{zh:`从已保存正文重建第${first}至${latest}章状态`,en:`rebuilding saved chapter projections ${first} through ${latest}`});
    const projectionReceipt = await replayChapterProjections({projectRoot:this.config.projectRoot,bookDir,bookId,chapters:index,first,allowNewHooks:options.allowNewHooks,language:book.language,signal:this.currentAbortSignal(),
      project: async (chapter,baseline) => {
        const content = await this.readChapterContent(bookDir,chapter.number);
        const chapterIntent = book.language==="en" ? "Project the facts of the saved chapter." : "根据已保存的正文重建事实。";
        const control = {chapterIntent,contextPackage:{chapter:chapter.number,selectedContext:[
          {source:"story/book_rules.md",reason:"Author constraints.",excerpt:bookRules,protection:"protected" as const},
        ]}};
        const oldState = renderCurrentStateProjection(baseline.currentState,book.language);
        const oldHooks = renderHooksProjection(baseline.hooks,book.language);
        const authority = {storyFrame,bookRules,chapterSummaries:renderChapterSummariesProjection(baseline.chapterSummaries,book.language)};
        try {
          let output = await writer.settleChapterState({book,bookDir,chapterNumber:chapter.number,title:chapter.title,content,
            ...control,baselineSnapshot:baseline,allowNewHooks:options.allowNewHooks});
          const validation = await validator.validate(content,chapter.number,oldState,output.updatedState,oldHooks,output.updatedHooks,
            book.language,withStateProjectionContext(authority,baseline,output.runtimeStateSnapshot));
          if (!validation.consistent || validation.reconciliationRequired) {
            const recovery = await reconcileChapterStateAfterReview({writer,validator,book,bookDir,chapterNumber:chapter.number,
              title:chapter.title,content,reducedControlInput:control,allowNewHooks:options.allowNewHooks,oldState,oldHooks,
              originalValidation:validation,initialOutput:output,authorityContext:authority,previousProjection:baseline,language:book.language,logger:this.config.logger});
            if (recovery.kind !== "reconciled") throw Object.assign(new Error("The chapter projection could not be reconciled."),{
              code:recovery.validation.failureCode ?? "STATE_PROJECTION_UNRESOLVED",observations:recovery.observations});
            output = recovery.output;
          }
          return {snapshot:output.runtimeStateSnapshot,currentStateMarkdown:output.updatedState,hooksMarkdown:output.updatedHooks,chapterSummariesMarkdown:output.updatedChapterSummaries};
        } catch (cause) {
          this.throwIfOperationAborted();
          const code = cause instanceof Error && "code" in cause && typeof cause.code==="string" ? cause.code : "STATE_PROJECTION_REPLAY_FAILED";
          throw Object.assign(new Error(`State recovery stopped at chapter ${chapter.number}: ${String(cause)}`,{cause}),{
            code,chapterNumber:chapter.number,recovery:projectionRecovery(bookId,first)});
        }
      },
    });
    return {chapterNumber:target,title:targetMeta.title,wordCount:targetMeta.wordCount,...projectionReceipt,
      review:{observations:[],summary:"Rebuilt derived state from the saved prose."},lengthTelemetry:targetMeta.lengthTelemetry,tokenUsage:targetMeta.tokenUsage};
  }

  // ---------------------------------------------------------------------------
  // Import operations (style imitation + canon for spinoff)
  // ---------------------------------------------------------------------------

  async generateStyleGuide(bookId: string, referenceText: string, sourceName?: string): Promise<string> {
    const sample = referenceText.trim();
    if (!sample) throw new Error("Reference text is required for style extraction.");

    const bookDir = this.state.bookDir(bookId);
    const storyDir = join(bookDir, "story");
    await mkdir(storyDir, { recursive: true });
    const book = await this.state.loadBookConfig(bookId);
    const language = book.language;
    const guide = await compileStyleGuide({
      client: this.config.client,
      model: this.config.model,
      projectRoot: this.config.projectRoot,
      referenceText: sample,
      sourceName,
      language,
      activeSkills: this.currentActivatedSkills("style-guide"),
      signal: this.currentAbortSignal(),
    });
    await syncWorkSourceArtifacts({projectRoot:this.config.projectRoot,workId:bookId,accept:true,
      writes:[{relativePath:join("works",bookId,"source/story/style_guide.md"),content:guide}]});
    return guide;
  }

  /**
   * Import canon from parent book for spinoff writing.
   * Projects the parent's current truth files into parent_canon.md without
   * asking an LLM to reinterpret facts the host already owns.
   */
  async importCanon(targetBookId: string, parentBookId: string): Promise<string> {
    const source=await readPinnedParentCanon(this.config.projectRoot,targetBookId,parentBookId);
    const target=await loadWorkManifest(this.config.projectRoot,targetBookId);
    await syncWorkSourceArtifacts({
      projectRoot:this.config.projectRoot,workId:targetBookId,accept:true,status:target.status,lineage:source.lineage,
      writes:[
        {relativePath:join("works",targetBookId,"source/story/parent_canon.md"),content:source.canon},
        ...(source.styleGuide?.trim()?[{relativePath:join("works",targetBookId,"source/story/style_guide.md"),content:source.styleGuide}]:[]),
      ],
    });
    return source.canon;
  }

  // ---------------------------------------------------------------------------
  // Chapter import (for continuation writing from existing chapters)
  // ---------------------------------------------------------------------------

  /**
   * Import existing chapters into a book. Reverse-engineers all truth files
   * via sequential replay so the Writer and Auditor can continue naturally.
   *
   * Step 1: Generate foundation (story_frame, volume_map, book_rules) from all chapters.
   * Step 2: Sequentially replay each chapter through ChapterAnalyzer to build truth files.
   */
  async importChapters(input: ImportChaptersInput): Promise<ImportChaptersResult> {
    this.throwIfOperationAborted();
    const emptyChapterNumbers = input.chapters.flatMap((chapter, index) => chapter.content.trim() ? [] : [index + 1]);
    if (!input.chapters.length || emptyChapterNumbers.length) {
      throw Object.assign(new Error(`Import requires manuscript text in every source chapter. Empty source chapters: ${JSON.stringify(emptyChapterNumbers)}.`), {
        code: 'CHAPTER_IMPORT_EMPTY_CONTENT', emptyChapterNumbers,
      });
    }
    const releaseLock = await this.state.acquireBookLock(input.bookId);
    try {
      const sourceBefore = await captureWorkSourceState(this.config.projectRoot, input.bookId);
      const book = await this.state.loadBookConfig(input.bookId);
      const bookDir = this.state.bookDir(input.bookId);
      const resolvedLanguage = book.language;

      const startFrom = input.resumeFrom ?? 1;
      const directionPath=join(bookDir,'story','import-direction.md');
      let continuationInstruction=input.continuationInstruction?.trim();
      if(continuationInstruction){
        await mkdir(join(bookDir,'story'),{recursive:true});
        await writeFile(directionPath,continuationInstruction+'\n','utf8');
      }else{
        try{continuationInstruction=(await readFile(directionPath,'utf8')).trim();}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      }

      const log = this.config.logger?.child("import");

      // Step 1: Generate foundation once. A failed replay preserves the draft
      // foundation, so retry can resume without paying for Architect again.
      const foundationReady = await this.state.isCompleteBookDirectory(bookDir);
      if (startFrom === 1 && !foundationReady) {
        log?.info(this.localize(resolvedLanguage, {
          zh: `步骤 1：从 ${input.chapters.length} 章生成基础设定...`,
          en: `Step 1: Generating foundation from ${input.chapters.length} chapters...`,
        }));
        const importContext = await compileImportSource({
          client: this.config.client,
          model: this.config.model,
          projectRoot: this.config.projectRoot,
          chapters: input.chapters,
          language: resolvedLanguage,
          activeSkills: this.currentActivatedSkills("import-context"),
          signal: this.currentAbortSignal(),
        });
        const foundationSource = importContext.markdown;
        if (importContext.compiled) {
          const runtimeDir = join(bookDir, "story", "runtime");
          await mkdir(runtimeDir, { recursive: true });
          await writeFile(join(runtimeDir, "import-context-trace.json"), JSON.stringify({
            mode: "semantic-compilation",
            sourceChapters: input.chapters.length,
            chunkCount: importContext.chunkCount,
          }, null, 2), "utf-8");
        }

        const architect = new ArchitectAgent(this.agentCtxFor("architect", input.bookId));
        const isSeries = input.importMode === "series";
        const foundation = await architect.generateFoundationFromImport(
          book,
          foundationSource,
          continuationInstruction,
          undefined,
          { importMode: isSeries ? "series" : "continuation" },
        );
        this.throwIfOperationAborted();
        await architect.writeFoundationFiles(
          bookDir,
          foundation,
          resolvedLanguage,
        );
        await this.resetImportReplayTruthFiles(bookDir, resolvedLanguage);
        await this.state.saveChapterIndex(input.bookId, [], { allowEmptyWithChapterFiles: true });
        await this.state.snapshotState(input.bookId, 0);

        log?.info(this.localize(resolvedLanguage, {
          zh: "基础设定已生成。",
          en: "Foundation generated.",
        }));
      } else if (startFrom === 1) {
        log?.info(this.localize(resolvedLanguage, {
          zh: "复用已保存的基础设定候选。",
          en: "Reusing the preserved foundation candidate.",
        }));
      }

      // Step 2: Sequential replay
      log?.info(this.localize(resolvedLanguage, {
        zh: `步骤 2：从第 ${startFrom} 章开始顺序回放...`,
        en: `Step 2: Sequential replay from chapter ${startFrom}...`,
      }));
      const writer = new WriterAgent(this.agentCtxFor("writer", input.bookId));
      const countingMode = resolveLengthCountingMode(book.language);
      let totalWords = 0;
      let importedCount = 0;

      for (let i = startFrom - 1; i < input.chapters.length; i++) {
        this.throwIfOperationAborted();
        const ch = input.chapters[i]!;
        const chapterNumber = i + 1;
        const chapterIntent=resolvedLanguage==='en'
          ? `Reconstruct the established facts and unresolved threads of imported chapter ${chapterNumber}. Preserve the supplied source text.`
          : `重建导入的第${chapterNumber}章已发生的事实和未解决线索，保留输入原文。`;
        const {contextPackage}=await this.prepareExistingChapterContext(book,chapterNumber,chapterIntent);

        log?.info(this.localize(resolvedLanguage, {
          zh: `分析章节 ${chapterNumber}/${input.chapters.length}：${ch.title}...`,
          en: `Analyzing chapter ${chapterNumber}/${input.chapters.length}: ${ch.title}...`,
        }));

        // Analyze chapter to get truth file updates
        const output = await writer.settleChapterState({
          book,
          bookDir,
          chapterNumber,
          baselineChapter:chapterNumber-1,
          content: ch.content,
          title: ch.title,
          chapterIntent,
          contextPackage,
        });
        this.throwIfOperationAborted();

        const chapterWordCount = countChapterLength(ch.content, countingMode);
        const persistedOutput: WriteChapterOutput = {
          ...output,
          content: ch.content,
          wordCount: chapterWordCount,
        };

        const existingIndex = await this.state.loadChapterIndex(input.bookId);
        const now = new Date().toISOString();
        const newEntry: ChapterMeta = {
          number: chapterNumber,
          title: output.title,
          wordCount: chapterWordCount,
          createdAt: now,
          updatedAt: now,
          observations: [],
          provenance: "imported",
          // The author's new-chapter limits do not rewrite preserved source.
          lengthSpec:buildLengthSpec(Math.max(1,chapterWordCount),book.language),
        };
        // Replace if exists (resume case), otherwise append
        const existingIdx = existingIndex.findIndex((e) => e.number === chapterNumber);
        const updatedIndex = existingIdx >= 0
          ? existingIndex.map((e, idx) => idx === existingIdx ? newEntry : e)
          : [...existingIndex, newEntry];
        await writer.saveChapter(bookDir, persistedOutput, resolvedLanguage, updatedIndex);

        importedCount++;
        totalWords += chapterWordCount;
      }

      if (input.chapters.length > 0) {
        await this.markBookActiveIfNeeded(input.bookId);
      }

      const nextChapter = input.chapters.length + 1;
      log?.info(this.localize(resolvedLanguage, {
        zh: `完成。已导入 ${importedCount} 章，共 ${formatLengthCount(totalWords, countingMode)}。下一章：${nextChapter}`,
        en: `Done. ${importedCount} chapters imported, ${formatLengthCount(totalWords, countingMode)}. Next chapter: ${nextChapter}`,
      }));

      // A resumed import also completes the preserved foundation and earlier
      // chapters named by this import, even when their bytes need no rewrite.
      const importPaths = [...(await captureWorkSourceState(this.config.projectRoot,input.bookId)).keys()].filter(path => {
        if (path === "source/book.json" || path === "source/chapters/index.json" || path.startsWith("source/story/")) return true;
        const chapter = /^source\/chapters\/(\d+)(?:_|\.)/.exec(path);
        return chapter !== null && Number(chapter[1]) >= 1 && Number(chapter[1]) <= input.chapters.length;
      });
      await syncWorkSourceArtifacts({projectRoot:this.config.projectRoot,workId:input.bookId,accept:true,
        acceptPaths:[...importPaths,...await changedWorkSourcePaths(this.config.projectRoot,input.bookId,sourceBefore)]});
      this.queuePhoneReaderSync(input.bookId);

      return {
        bookId: input.bookId,
        importedCount,
        totalWords,
        nextChapter,
      };
    } finally {
      await releaseLock();
    }
  }

  private static addUsage(
    a: TokenUsageSummary,
    b?: { readonly promptTokens: number; readonly completionTokens: number; readonly totalTokens: number },
  ): TokenUsageSummary {
    if (!b) return a;
    return {
      promptTokens: a.promptTokens + b.promptTokens,
      completionTokens: a.completionTokens + b.completionTokens,
      totalTokens: a.totalTokens + b.totalTokens,
    };
  }

  private async buildPersistenceOutput(
    bookId: string,
    book: BookConfig,
    bookDir: string,
    chapterNumber: number,
    output: WriteChapterOutput,
    finalContent: string,
    countingMode: Parameters<typeof countChapterLength>[1],
    reducedControlInput: {
      chapterIntent: string;
      contextPackage: ContextPackage;
    },
  ): Promise<WriteChapterOutput> {
    if (finalContent === output.content) {
      return output;
    }

    const writer = new WriterAgent(this.agentCtxFor("writer", bookId));
    const analyzed = await writer.settleChapterState({
      book,
      bookDir,
      chapterNumber,
      content: finalContent,
      title: output.title,
      chapterIntent: reducedControlInput.chapterIntent,
      contextPackage: reducedControlInput.contextPackage,
    });

    return {
      ...analyzed,
      content: finalContent,
      wordCount: countChapterLength(finalContent, countingMode),
      tokenUsage: output.tokenUsage,
    };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async prepareWriteInput(
    book: BookConfig,
    bookDir: string,
    chapterNumber: number,
    externalContext?: string,
    options?: {
      readonly lengthSpec?: LengthSpec;
      readonly replanningFeedback?: string;
      readonly productionPlan?: ContextPackage["selectedContext"][number];
      readonly readerFeedback?: string;
      readonly recentStory?: ContextPackage["selectedContext"][number];
    },
  ): Promise<Pick<WriteChapterInput, "externalContext" | "chapterIntent" | "chapterMemo" | "chapterIntentData" | "contextPackage"> & {
    readonly contextTrace?: ChapterContextTraceSummary;
    readonly lengthSpec?: LengthSpec;
  }> {
    const { plan, composed } = await this.createGovernedArtifacts(
      book,
      bookDir,
      chapterNumber,
      externalContext,
      { reuseExistingIntentWhenContextMissing: true, ...options },
    );

    return {
      externalContext,
      chapterIntent: plan.intentMarkdown,
      chapterMemo: plan.memo,
      chapterIntentData: plan.intent,
      contextPackage: options?.productionPlan ? { ...composed.contextPackage,
        selectedContext: [options.productionPlan, ...composed.contextPackage.selectedContext],
      } : composed.contextPackage,
      lengthSpec: plan.capacity?.suggestedTarget !== undefined && options?.lengthSpec
        ? { ...options.lengthSpec, target: plan.capacity.suggestedTarget }
        : options?.lengthSpec,
      contextTrace: {
        tracePath: relativeToBookDir(bookDir, composed.tracePath),
        selectedSources: [...composed.trace.selectedSources],
        protectedSources: [...composed.trace.contextTiers.protectedSources],
        compressibleSources: [...composed.trace.contextTiers.compressibleSources],
        tokenBudget: { ...composed.trace.tokenBudget },
        ...(composed.trace.retrieval ? {
          retrieval: {
            ...composed.trace.retrieval,
            candidates: composed.trace.retrieval.candidates.map((candidate) => ({ ...candidate })),
            ...(composed.trace.retrieval.semanticSelectedIds
              ? { semanticSelectedIds: [...composed.trace.retrieval.semanticSelectedIds] }
              : {}),
          },
        } : {}),
        ...(composed.trace.compression ? {
          compression: {
            ...composed.trace.compression,
            protectedSources: [...composed.trace.compression.protectedSources],
            compressedSources: [...composed.trace.compression.compressedSources],
          },
        } : {}),
      },
    };
  }

  private async resetImportReplayTruthFiles(
    bookDir: string,
    language: LengthLanguage,
  ): Promise<void> {
    const storyDir = join(bookDir, "story");

    await Promise.all([
      writeFile(
        join(storyDir, "current_state.md"),
        this.buildImportReplayStateSeed(language),
        "utf-8",
      ),
      writeFile(
        join(storyDir, "pending_hooks.md"),
        this.buildImportReplayHooksSeed(language),
        "utf-8",
      ),
      rm(join(storyDir, "chapter_summaries.md"), { force: true }),
      rm(join(storyDir, "volume_summaries.md"), { force: true }),
      rm(join(storyDir, "memory.db"), { force: true }),
      rm(join(storyDir, "memory.db-shm"), { force: true }),
      rm(join(storyDir, "memory.db-wal"), { force: true }),
      rm(join(storyDir, "state"), { recursive: true, force: true }),
      rm(join(storyDir, "snapshots"), { recursive: true, force: true }),
    ]);
    await createInitialRuntimeState({ bookDir, language, hooks: [] });
  }

  private buildImportReplayStateSeed(language: LengthLanguage): string {
    if (language === "en") {
      return [
        "# Current State",
        "",
        "| Field | Value |",
        "| --- | --- |",
        "| Current Chapter | 0 |",
        "| Current Location | (not set) |",
        "| Protagonist State | (not set) |",
        "| Current Goal | (not set) |",
        "| Current Constraint | (not set) |",
        "| Current Alliances | (not set) |",
        "| Current Conflict | (not set) |",
        "",
      ].join("\n");
    }

    return [
      "# 当前状态",
      "",
      "| 字段 | 值 |",
      "| --- | --- |",
      "| 当前章节 | 0 |",
      "| 当前位置 | （未设定） |",
      "| 主角状态 | （未设定） |",
      "| 当前目标 | （未设定） |",
      "| 当前限制 | （未设定） |",
      "| 当前敌我 | （未设定） |",
      "| 当前冲突 | （未设定） |",
      "",
    ].join("\n");
  }

  private buildImportReplayHooksSeed(language: LengthLanguage): string {
    if (language === "en") {
      return [
        "# Pending Hooks",
        "",
        "| hook_id | start_chapter | type | status | last_advanced_chapter | expected_payoff | notes |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "",
      ].join("\n");
    }

    return [
      "# 伏笔池",
      "",
      "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 备注 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "",
    ].join("\n");
  }

  private assertChapterContentNotEmpty(content: string, chapterNumber: number, stage: string): void {
    if (content.trim().length > 0) return;
    throw new Error(`Chapter ${chapterNumber} has empty chapter content after ${stage}`);
  }

  private buildLengthTelemetry(params: {
    lengthSpec: LengthSpec;
    writerCount: number;
    postReviseCount: number;
    finalCount: number;
    repairApplied: boolean;
  }): LengthTelemetry {
    return {
      target: params.lengthSpec.target,
      countingMode: params.lengthSpec.countingMode,
      writerCount: params.writerCount,
      postReviseCount: params.postReviseCount,
      finalCount: params.finalCount,
      repairApplied: params.repairApplied,
    };
  }

  private async collectReviewObservations(params: {
    auditor: ContinuityAuditor;
    book: BookConfig;
    bookDir: string;
    chapterContent: string;
    chapterNumber: number;
    language: LengthLanguage;
    auditOptions: {
      temperature?: number;
      priorFindings?: readonly Observation[];
      contextPackage: ContextPackage;
    };
  }): Promise<AuditResult> {
    const contextPackage = await this.withPreviousChapterContext(
      params.bookDir,
      params.chapterNumber,
      params.auditOptions.contextPackage,
    );
    const llmAudit = await params.auditor.auditChapter(
      params.bookDir,
      params.chapterContent,
      params.chapterNumber,
      params.book.genre,
      {
        language: params.language,
        contextPackage,
        priorFindings: params.auditOptions.priorFindings,
        ...(params.auditOptions.temperature === undefined ? {} : { temperature: params.auditOptions.temperature }),
      },
    );
    return {
      ...llmAudit,
      observations: [
        ...llmAudit.observations,
        ...proseLintObservations(params.chapterContent, params.language, `chapter-${params.chapterNumber}`, llmAudit.observations,
          { targetHash: chapterReviewContentHash(params.chapterContent, params.chapterNumber) }),
      ],
      summary: llmAudit.summary,
      tokenUsage: llmAudit.tokenUsage,
    };
  }

  private async withPreviousChapterContext(
    bookDir: string,
    chapterNumber: number,
    contextPackage: ContextPackage,
  ): Promise<ContextPackage> {
    if (chapterNumber <= 1) return contextPackage;
    const previousContent = await this.readChapterContent(bookDir, chapterNumber - 1);
    return {
      ...contextPackage,
      selectedContext: [
        ...contextPackage.selectedContext,
        {
          source: `runtime/previous_chapter#${chapterNumber - 1}`,
          reason: "Previous chapter text required for transition review.",
          excerpt: previousContent,
          protection: "protected",
        },
      ],
    };
  }

  private async markBookActiveIfNeeded(bookId: string): Promise<void> {
    const book = await this.state.loadBookConfig(bookId);
    if (book.status !== "outlining") return;

    await this.state.saveBookConfig(bookId, {
      ...book,
      status: "active",
      updatedAt: new Date().toISOString(),
    });
  }

  private async prepareExistingChapterContext(book:BookConfig,chapterNumber:number,chapterIntent:string,checkpointChapter?:number) {
    const contextPackage=await new ComposerAgent(this.agentCtxFor('composer',book.id)).selectTaskContext({
      bookDir:this.state.bookDir(book.id),chapterNumber,goal:chapterIntent,language:book.language,checkpointChapter,
    });
    const rules=productionAuthority(await readFile(join(this.state.bookDir(book.id),'story/book_rules.md'),'utf8'));
    const authorRequest=currentExecutionAuthorRequest();
    // selectTaskContext synthesizes this memo from the coordinator's task.
    // It is not an author-authored rule or an established story fact.
    const selectedContext=authorRequest?contextPackage.selectedContext.map(entry=>entry.source==='runtime/chapter_memo'
      ? {source:'author_request',reason:'Original author request for this operation.',excerpt:authorRequest,protection:'protected' as const}
      : entry):contextPackage.selectedContext;
    return {chapterIntent,contextPackage:{...contextPackage,selectedContext:[...selectedContext,
      {source:'story/book_rules.md',reason:'Author constraints for the existing chapter.',excerpt:rules,protection:'protected' as const},
    ]}};
  }

  private async createGovernedArtifacts(
    book: BookConfig,
    bookDir: string,
    chapterNumber: number,
    externalContext?: string,
    options?: {
      readonly reuseExistingIntentWhenContextMissing?: boolean;
      readonly productionPlan?: ContextPackage["selectedContext"][number];
      readonly readerFeedback?: string;
      readonly recentStory?: ContextPackage["selectedContext"][number];
      readonly lengthSpec?: LengthSpec;
      readonly replanningFeedback?: string;
    },
  ): Promise<{
    plan: PlanChapterOutput;
    composed: ComposeChapterOutput;
  }> {
    const plan = await this.resolveGovernedPlan(book, bookDir, chapterNumber, externalContext, options);
    const composerCtx = this.agentCtxFor("composer", book.id);
    const composer = new ComposerAgent(composerCtx);
    const composed = await composer.composeChapter({
      book,
      bookDir,
      chapterNumber,
      plan,
      referenceContextProvider: (request) => selectBookReferenceContext(
        this.config.projectRoot,
        book.id,
        request,
        (selectionRequest) => composer.selectReferenceSections(selectionRequest),
      ),
      onContextCompression: this.config.onContextCompression,
    });

    return { plan, composed };
  }

  private async resolveGovernedPlan(
    book: BookConfig,
    bookDir: string,
    chapterNumber: number,
    externalContext?: string,
    options?: {
      readonly reuseExistingIntentWhenContextMissing?: boolean;
      readonly productionPlan?: ContextPackage["selectedContext"][number];
      readonly readerFeedback?: string;
      readonly recentStory?: ContextPackage["selectedContext"][number];
      readonly lengthSpec?: LengthSpec;
      readonly replanningFeedback?: string;
    },
  ): Promise<PlanChapterOutput> {
    const persisted = !book.autonomousLongform && options?.reuseExistingIntentWhenContextMissing && !options.replanningFeedback
      ? await loadPersistedPlan(bookDir, chapterNumber, externalContext)
      : null;
    const memoLanguage = book.language === "en" ? "en" : "zh";
    const persistedMemoIsLedger = persisted !== null && assessMemoDensity(persisted.memo.body, memoLanguage).dense;
    const lengthSpec = options?.lengthSpec;
    if (persisted?.readerReviewed && !persistedMemoIsLedger && (!lengthSpec || (persisted.capacity
      && JSON.stringify(persisted.reviewedLength) === JSON.stringify(lengthSpec)))) return persisted;
    const planner = new PlannerAgent(this.agentCtxFor("planner", book.id));
    const protectedBoundaries = book.autonomousLongform ? undefined
      : productionAuthority(await readFile(join(bookDir, "story", "book_rules.md"), "utf-8"));
    const planChapter = (replanningFeedback?: string, existingPlan?: PlanChapterOutput, reviewLength = lengthSpec) =>
      planner.planChapter({
        book, bookDir, chapterNumber, externalContext, existingPlan, replanningFeedback, lengthSpec: reviewLength,
        productionPlan: options?.productionPlan, recentStory: options?.recentStory, readerFeedback: options?.readerFeedback,
        reviewMemo: book.autonomousLongform ? undefined : async (memo, previousEnding) => {
          this.throwIfOperationAborted();
          this.logStage(book.language, { zh: "检查章策和剧情容量", en: "checking chapter plan and story capacity" });
          const reviewInput = { book, memo, previousEnding, lengthSpec: reviewLength, protectedBoundaries };
          const reviewer = this.agentCtxFor("chapter-plan-reviewer", book.id);
          try {
            return await new ChapterPlanReviewerAgent(reviewer).reviewPlan(reviewInput);
          } catch (error) {
            this.throwIfOperationAborted();
            const fallback = this.agentCtxFor("planner", book.id);
            if ((error instanceof Error && error.name === "AbortError") || this.config.modelOverrides?.["chapter-plan-reviewer"]
              || (reviewer.model === fallback.model && reviewer.client.service === fallback.client.service)) throw error;
            this.logStage(book.language, { zh: "章策审查模型不可用，改用规划模型复核容量", en: "checking story capacity with the planning model after a reviewer failure" });
            return new ChapterPlanReviewerAgent(fallback).reviewPlan(reviewInput);
          }
        },
      });
    let plan = await planChapter(options?.replanningFeedback, persistedMemoIsLedger ? undefined : persisted ?? undefined);
    const acceptableTarget = (target: number | undefined) => target !== undefined && lengthSpec !== undefined
      && target >= (lengthSpec.minChapterLength ?? 1) && target <= (lengthSpec.maxChapterLength ?? Infinity)
      && target !== lengthSpec.target;
    let target = plan.capacity?.status === "revise" && acceptableTarget(plan.capacity.suggestedTarget)
      ? plan.capacity.suggestedTarget : undefined;
    if (plan.capacity?.status === "revise") {
      const reason = plan.capacity.reason;
      plan = await planChapter([options?.replanningFeedback, reason].filter(Boolean).join("\n"), undefined,
        target !== undefined && lengthSpec ? { ...lengthSpec, target } : lengthSpec);
    }
    if (plan.capacityReviewUnavailable) {
      throw Object.assign(new Error(this.localize(book.language, {
        zh: `无法确认第${chapterNumber}章的剧情容量。${plan.capacityReviewUnavailable}`,
        en: `The story capacity of chapter ${chapterNumber} could not be verified. ${plan.capacityReviewUnavailable}`,
      })), { code: "CHAPTER_PLAN_CAPACITY_UNAVAILABLE", chapterNumber });
    }
    if (plan.capacity && plan.capacity.status !== "enough") {
      const reason = plan.capacity.reason;
      throw Object.assign(new Error(this.localize(book.language, {
        zh: `第${chapterNumber}章的规划与篇幅要求仍有冲突。${reason}\n请确认可调整的章长或情节范围。`,
        en: `Chapter ${chapterNumber} still conflicts with its plan or length requirements. ${reason}\nConfirm which length or story constraints may change.`,
      })), { code: "CHAPTER_PLAN_CAPACITY_CONFLICT", chapterNumber, reason });
    }
    if (target === undefined && acceptableTarget(plan.capacity?.suggestedTarget)) target = plan.capacity?.suggestedTarget;
    if (plan.capacity) plan = { ...plan, capacity: { ...plan.capacity, suggestedTarget: target } };
    // Persist in the new memo format so subsequent compose/write phases can
    // skip the planner LLM call when no new context is supplied.
    await savePersistedPlan(bookDir, plan, lengthSpec, externalContext);
    return plan;
  }

  private async emitWebhook(
    event: WebhookEvent,
    bookId: string,
    chapterNumber?: number,
    data?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.config.notifyChannels || this.config.notifyChannels.length === 0) return;
    await dispatchWebhookEvent(this.config.notifyChannels, {
      event,
      bookId,
      chapterNumber,
      timestamp: new Date().toISOString(),
      data,
    });
  }

  private async readChapterContent(bookDir: string, chapterNumber: number): Promise<string> {
    const chaptersDir = join(bookDir, "chapters");
    const files = await readdir(chaptersDir);
    const paddedNum = String(chapterNumber).padStart(4, "0");
    const chapterFile = files.find((f) => f.startsWith(paddedNum) && f.endsWith(".md"));
    if (!chapterFile) {
      throw new Error(`Chapter ${chapterNumber} file not found in ${chaptersDir}`);
    }
    const raw = await readFile(join(chaptersDir, chapterFile), "utf-8");
    // Strip the title line
    const lines = raw.split("\n");
    const contentStart = lines.findIndex((l, i) => i > 0 && l.trim().length > 0);
    return contentStart >= 0 ? lines.slice(contentStart).join("\n") : raw;
  }
}
