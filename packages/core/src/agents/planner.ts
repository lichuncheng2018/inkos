import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { numberReviewSource, resolveObservationSources } from "../models/observation.js";
import type { ProductionPlan } from "../pipeline/production-plan.js";
import { Type } from "@sinclair/typebox";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BaseAgent } from "./base.js";
import type { HookRecord } from "../models/runtime-state.js";
import type { BookConfig } from "../models/book.js";
import type { LengthSpec } from "../models/length-governance.js";
import { buildLengthSpec } from "../utils/length-metrics.js";
import {
  ChapterIntentSchema,
  ChapterMemoSchema,
  type ChapterIntent,
  type ChapterMemo,
  type ContextPackage,
} from "../models/input-governance.js";
import { loadPlanningSeedMaterials, type PlanningSeedMaterials } from "../utils/planning-materials.js";
import { assessMemoDensity, memoDensityFeedback, memoNotesFeedback } from "../utils/memo-density.js";
import { ChapterMemoToolSchema } from "./planner-tool.js";
import {
  buildPlannerUserMessage,
  getPlannerMemoSystemPrompt,
  type ReaderPlanRevision,
} from "./planner-prompts.js";
import { ComposerAgent } from "./composer.js";
import type { ChapterPlanCapacityGuidance, ChapterPlanReviewResult } from "./chapter-plan-reviewer.js";
import { longformPromptContract } from "./longform-prompt-contract.js";

/** Sources the reconciliation request already carries as its own fields: the memo, the locked rules,
 * the story frame and the structured open hooks. */
const RECONCILE_SUPPLIED_SOURCES = /^(?:runtime\/chapter_memo$|story\/book_rules\.md(?:#|$)|story\/outline\/story_frame\.md(?:#|$)|story\/pending_hooks\.md#)/u;
const EVENT_QUOTE_LIMIT = 600;
const quoteSize = (quote: string) => quote.replace(/\s+/gu, "").length;

// A broad citation may include the whole setup. Keep its ending only when
// a concrete result uniquely anchors it and no shared phrase is lost.
function narrowResultQuote(event: string, quote: string): string | undefined {
  const lines = quote.split("\n");
  let start = lines.length, size = 0;
  while (start > 0) {
    size += quoteSize(lines[start - 1]!);
    if (size > EVENT_QUOTE_LIMIT) break;
    start--;
  }
  while (start < lines.length && !lines[start]!.trim()) start++;
  const suffix = lines.slice(start).join("\n");
  if (!suffix.trim()) return undefined;

  const outcome = event.split(/[，。；！？]/u).filter(Boolean).slice(-2).join("，");
  const quantity = /(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿]+)[张名位份枚块件笔台单本次人元股万亿]/gu;
  const amounts = outcome.match(quantity);
  const cited = quote.match(quantity) ?? [];
  const kept = new Set(suffix.match(quantity) ?? []);
  if (!amounts?.length || amounts.some(amount => !kept.has(amount) || cited.filter(item => item === amount).length !== 1)) return undefined;

  // Check overlapping phrases as well as identifiers and numeric values.
  const anchors = new Set<string>();
  for (const match of event.matchAll(/(?=(\p{Script=Han}{3}))|([a-zA-Z0-9]+(?:\.\d+)?)/gu)) {
    const term = match[1] ?? match[2]!;
    if (!quote.includes(term)) continue;
    if (!suffix.includes(term)) return undefined;
    if (match[1]) anchors.add(term);
  }
  return anchors.size >= 2 ? suffix : undefined;
}

/** The governed context for production-plan reconciliation, without copies of its other inputs or selection metadata. */
export function reconciliationContext(context: ContextPackage): ReadonlyArray<{ readonly source: string; readonly excerpt: string }> {
  return context.selectedContext.flatMap(({ source, excerpt }) =>
    excerpt?.trim() && !RECONCILE_SUPPLIED_SOURCES.test(source) ? [{ source, excerpt }] : []);
}

export interface PlanChapterInput {
  readonly book: BookConfig;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly lengthSpec?: LengthSpec;
  readonly externalContext?: string;
  readonly existingPlan?: PlanChapterOutput;
  readonly productionPlan?: ContextPackage["selectedContext"][number];
  readonly readerFeedback?: string;
  readonly recentStory?: ContextPackage["selectedContext"][number];
  readonly reviewMemo?: (memo: ChapterMemo, previousEnding?: string) => Promise<ChapterPlanReviewResult>;
  /** Editorial guidance from a prior capacity review; never treated as author direction. */
  readonly replanningFeedback?: string;
}

export interface PlanChapterOutput {
  readonly intent: ChapterIntent;
  readonly memo: ChapterMemo;
  readonly intentMarkdown: string;
  readonly plannerInputs: ReadonlyArray<string>;
  readonly runtimePath: string;
  readonly readerReviewed?: boolean;
  readonly capacity?: ChapterPlanCapacityGuidance;
  readonly capacityReviewUnavailable?: string;
}

interface PlanChapterMemoInput {
  readonly chapterNumber: number;
  readonly book?: Pick<BookConfig, "title" | "genre" | "platform">;
  readonly contextPackage: ContextPackage;
  readonly currentInstruction?: string;
  readonly readerFeedback?: string;
  readonly readerRevision?: ReaderPlanRevision;
  readonly replanningFeedback?: string;
  readonly language?: "zh" | "en";
  readonly lengthSpec: LengthSpec;
  readonly autonomous?: boolean;
  readonly onUsage?: (usage: import("./writer.js").TokenUsage) => void;
}

/**
 * The model submits the semantic plan through a typed Pi tool. The host owns
 * chapter identity and persists a readable projection separately.
 */
export class PlannerAgent extends BaseAgent {
  get name(): string {
    return "planner";
  }

  async planChapter(input: PlanChapterInput): Promise<PlanChapterOutput> {
    const storyDir = join(input.bookDir, "story");
    const runtimeDir = join(storyDir, "runtime");
    await mkdir(runtimeDir, { recursive: true });

    const seedMaterials = await loadPlanningSeedMaterials({
      bookDir: input.bookDir,
      chapterNumber: input.chapterNumber,
    });
    let prepared: ReturnType<PlannerAgent["prepareMemoInput"]> | undefined;
    const prepare = () => prepared ??= this.prepareMemoInput(input, seedMaterials);
    const existing = input.existingPlan;
    let memo = existing?.memo ?? await this.planChapterMemo({ ...(await prepare()).request, replanningFeedback: input.replanningFeedback });
    let readerReviewed = false;
    let capacity: ChapterPlanCapacityGuidance | undefined;
    let capacityReviewUnavailable: string | undefined;
    if (input.reviewMemo) {
      const isEnglish = input.book.language === "en";
      let review: ChapterPlanReviewResult | undefined;
      try {
        review = await input.reviewMemo(memo, seedMaterials.previousEndingExcerpt);
        this.ctx.signal?.throwIfAborted();
        capacity = review.capacity;
        readerReviewed = true;
        if (input.lengthSpec && !capacity) {
          capacityReviewUnavailable = "The chapter plan review did not return a capacity judgment.";
        }
      } catch (error) {
        this.ctx.signal?.throwIfAborted();
        if (error instanceof Error && error.name === "AbortError") throw error;
        const reason = error instanceof Error ? error.message : String(error);
        if (input.lengthSpec) {
          capacity = undefined;
          capacityReviewUnavailable = reason;
        }
        this.log?.warn(isEnglish ? `Chapter plan review could not be applied; using the original plan: ${reason}` : `章策读者审查未能应用，沿用原章策：${reason}`);
      }
      const feedback = review?.feedback.trim();
      if (feedback && (!input.lengthSpec || capacity?.status === "enough")) {
        try {
          this.log?.info(isEnglish ? "Reworking the chapter plan once from reader feedback." : "根据读者反馈重排一次章策。");
          const { request } = await prepare();
          const revised = await this.planChapterMemo({ ...request, readerRevision: { draft: memo, feedback }, replanningFeedback: input.replanningFeedback });
          const revisedCapacity = input.lengthSpec ? (await input.reviewMemo(revised, seedMaterials.previousEndingExcerpt)).capacity : undefined;
          this.ctx.signal?.throwIfAborted();
          if (!input.lengthSpec || revisedCapacity?.status === "enough") {
            memo = revised;
            capacity = revisedCapacity ?? capacity;
          }
        } catch (error) {
          this.ctx.signal?.throwIfAborted();
          if (error instanceof Error && error.name === "AbortError") throw error;
          const reason = error instanceof Error ? error.message : String(error);
          this.log?.warn(isEnglish ? `Keeping the reviewed chapter plan: ${reason}` : `保留已审查的章策：${reason}`);
        }
      }
    }
    this.ctx.signal?.throwIfAborted();
    if (existing && memo === existing.memo) {
      return input.reviewMemo ? { ...existing, readerReviewed, capacity, capacityReviewUnavailable } : existing;
    }

    const intent = ChapterIntentSchema.parse({ chapter: input.chapterNumber, goal: memo.goal });
    const runtimePath = join(runtimeDir, `chapter-${String(input.chapterNumber).padStart(4, "0")}.intent.md`);
    const intentMarkdown = this.renderIntentMarkdown(intent, memo);
    await writeFile(runtimePath, intentMarkdown, "utf-8");
    return {
      intent,
      memo,
      intentMarkdown,
      plannerInputs: (await prepare()).plannerInputs,
      runtimePath,
      ...(readerReviewed ? { readerReviewed: true } : {}),
      ...(capacity ? { capacity } : {}),
      ...(capacityReviewUnavailable ? { capacityReviewUnavailable } : {}),
    };
  }

  private async prepareMemoInput(input: PlanChapterInput, seedMaterials: PlanningSeedMaterials): Promise<{
    readonly request: PlanChapterMemoInput;
    readonly plannerInputs: ReadonlyArray<string>;
  }> {
    // Books created from a brief start with author_intent.md holding the same text.
    const brief = seedMaterials.brief.trim();
    const distinctBrief = brief && brief !== seedMaterials.authorIntent.trim() ? brief : "";
    const taskGoal = [...new Set([
      input.externalContext,
      seedMaterials.currentFocus,
      seedMaterials.authorIntent,
      distinctBrief,
    ].map((value) => value?.trim()).filter(Boolean))].join("\n\n")
      || (input.book.language === "en"
        ? `Continue chapter ${input.chapterNumber} from the current Work state.`
        : `根据当前作品状态续写第${input.chapterNumber}章。`);
    const selected = await new ComposerAgent(this.ctx).selectTaskContext({
      bookDir: input.bookDir,
      chapterNumber: input.chapterNumber,
      goal: taskGoal,
      language: input.book.language,
    });
    // taskGoal only steers source selection; the instruction, focus and intent
    // already reach the memo request as their own inputs.
    const governed = selected.selectedContext.filter((entry) => entry.source !== "runtime/chapter_memo");
    const directionEnd = governed.findIndex((entry) => entry.source === "story/author_intent.md") + 1;
    const contextPackage: ContextPackage = {
      ...selected,
      selectedContext: [
        ...governed.slice(0, directionEnd),
        ...(distinctBrief
          ? [{
              source: "story/brief.md",
              reason: "Original creation brief. Where it differs from author intent or current focus, those documents take precedence.",
              excerpt: distinctBrief,
              protection: "protected" as const,
            }]
          : []),
        ...(input.productionPlan ? [input.productionPlan] : []),
        ...(input.recentStory ? [input.recentStory] : []),
        ...governed.slice(directionEnd),
        ...(seedMaterials.previousEndingExcerpt
          ? [{
              source: `runtime/previous_chapter#${input.chapterNumber - 1}`,
              reason: "Previous chapter text required for chapter transition planning.",
              excerpt: seedMaterials.previousEndingExcerpt,
              protection: "protected" as const,
            }]
          : []),
      ],
    };
    return {
      plannerInputs: contextPackage.selectedContext.map((entry) => entry.source),
      request: {
        chapterNumber: input.chapterNumber,
        book: input.book,
        autonomous: input.book.autonomousLongform,
        contextPackage,
        currentInstruction: input.externalContext,
        readerFeedback: input.readerFeedback,
        language: input.book.language,
        lengthSpec: input.lengthSpec ?? buildLengthSpec(input.book.chapterWordCount, input.book.language, input.book),
      },
    };
  }

  async reconcileProductionPlan(input: { chapterNumber: number; content: string; memo: ChapterMemo;
    context: ContextPackage; storyFrame: string; bookRules: string;
    pendingHooks: readonly HookRecord[];
  }): Promise<{ plan: ProductionPlan; usage: import("./writer.js").TokenUsage }> {
    const openHooks = input.pendingHooks.filter(hook => hook.status !== "resolved" && hook.status !== "superseded");
    const knownHookIds = new Set(openHooks.map(hook => hook.hookId));
    const source = "chapter-" + input.chapterNumber;
    const { content, context, ...reference } = input;
    const sources = new Map([[source, content]]);
    const quotesFor = (events: readonly { startLine: number; endLine: number; event: string }[]) =>
      resolveObservationSources(events.map(({ event, startLine, endLine }) => ({
        code: "completed-event", summary: event, evidence: [], sourceRefs: [{ sourceId: source, startLine, endLine }],
      })), sources).map(item => item.sourceRefs[0]!.quote);
    let quotes: string[] = [];
    const { result, usage } = await this.submitStructured([
      { role: "system", content: `${longformPromptContract("planner", "zh")}\n\nCarry forward the consequences of the central choice. Avoid unrelated showcases and obsolete work that existing capabilities can already handle. Reconcile the remaining story stage after this chapter. Accepted prose is the factual boundary. Identify consequential events now complete, including those pulled forward from future assignments, and cite numbered lines from the chapter. Supply the actual in-story time when it is known. Work from the accepted stage and original outline seeds. Carry forward pending consequences and explicit timing, locked rules and story direction. Revise any part of the unwritten stage that depends on changed facts, add useful new consequences, and remove completed events from future work. Record the dramatic turn as it happened, including the pressure, choice, consequence and any question genuinely left alive. Build the next chapter around a consequence or another character’s objective that can produce a new choice. If a similar activity recurs, change what drives the scene. A new skill can alter an ongoing action without requiring a scene arranged to test it. Update the planned payoff of existing pending hooks when the new story makes its old event or chapter assignment stale. Preserve their established facts and explicitly locked anchors. Mark projected developments as plans; never give characters knowledge, resources or abilities they have not earned.` },
      { role: "user", content: JSON.stringify({ ...reference, context: reconciliationContext(context), pendingHooks: openHooks, numberedChapter: numberReviewSource(content) }) },
    ], {
      name: "submit_production_plan", label: "Reconcile the unwritten story",
      description: "Submit what happened on the page and the updated plan for the remaining stage.",
      parameters: Type.Object({
        completed: Type.Array(Type.Object({ event: Type.String({ minLength: 1, maxLength: 300 }), startLine: Type.Integer({ minimum: 1 }), endLine: Type.Integer({ minimum: 1 }),
          storyTime: Type.Optional(Type.String({ minLength: 1, maxLength: 150 })) }, { additionalProperties: false }), {
          minItems: 1, maxItems: 12,
          description: `Cite the shortest numbered passage proving each result, usually one to three lines. Each range may contain at most ${EVENT_QUOTE_LIMIT} non-whitespace characters. Omit the setup.`,
        }),
        dramaticTurn: Type.Object({ pressure: Type.String({ maxLength: 250 }), choice: Type.String({ maxLength: 250 }),
          consequence: Type.String({ minLength: 1, maxLength: 250 }), nextQuestion: Type.String({ maxLength: 250 }) }, { additionalProperties: false }),
        nextChapter: Type.String({ maxLength: 1600 }),
        remainingStage: Type.String({ maxLength: 5000 }),
        hookUpdates: Type.Optional(Type.Array(Type.Object({ hookId: Type.String({ minLength: 1 }),
          expectedPayoff: Type.String({ minLength: 1, maxLength: 600 }) }, { additionalProperties: false }))),
        concludesWork: Type.Optional(Type.Boolean({ description: "True only if this prose resolves the work’s central conflict and commitments and naturally ends the whole story." })),
      }, { additionalProperties: false }),
      validate: plan => {
        if (plan.concludesWork ? Boolean(plan.nextChapter.trim() || plan.remainingStage.trim()) : !plan.nextChapter.trim() || !plan.remainingStage.trim()) {
          throw new Error("An ongoing work requires a next chapter and remaining stage. A concluded work requires empty future plans.");
        }
        const ids = (plan.hookUpdates ?? []).map(item => item.hookId);
        if (ids.some(id => !knownHookIds.has(id)) || new Set(ids).size !== ids.length) {
          throw new Error("Future hook updates require distinct existing pending hook IDs.");
        }
        quotes = quotesFor(plan.completed);
        return plan;
      },
    // A reasoning model spends part of this budget before it writes the tool call, and a full
    // remaining stage alone may approach 5000 characters; recover a truncated call with a larger budget.
    }, { professionalGuidance: false, maxTokens: Math.min(16_384, this.ctx.client.defaults.maxTokens), recoverOutputLimit: true });

    const completed = result.completed.map(({ startLine, endLine, ...event }, index) => {
      const quote = quotes[index]!;
      const narrowed = quoteSize(quote) > EVENT_QUOTE_LIMIT ? narrowResultQuote(event.event, quote) : undefined;
      return { ...event, quote: narrowed ?? quote };
    });
    // Keep the proposal local. A citation correction needs only the chapter and
    // affected events, never a second generation of the entire remaining stage.
    const oversized = completed.flatMap(({ quote, event }, index) => {
      const size = quoteSize(quote);
      const { startLine, endLine } = result.completed[index]!;
      return size > EVENT_QUOTE_LIMIT ? [{ index, event, startLine, endLine, size }] : [];
    });
    let totalUsage = usage;
    if (oversized.length) {
      const repair = await this.submitStructured([
        { role: "system", content: `Narrow each listed event citation to the shortest numbered passage proving the result, usually one to three lines within its original range. Maximum ${EVENT_QUOTE_LIMIT} non-whitespace characters per citation. Return only the listed indices and their corrected line numbers.` },
        { role: "user", content: JSON.stringify({ oversized, numberedChapter: numberReviewSource(content) }) },
      ], {
        name: "submit_event_citations", label: "Correct event citations",
        description: "Submit one shorter citation per listed event using its original index.",
        parameters: Type.Object({
          ranges: Type.Array(Type.Object({
            index: Type.Integer({ minimum: 0 }), startLine: Type.Integer({ minimum: 1 }), endLine: Type.Integer({ minimum: 1 }),
          }, { additionalProperties: false }), { minItems: oversized.length, maxItems: oversized.length }),
        }, { additionalProperties: false }),
        validate: patch => {
          const pending = new Map(oversized.map(item => [item.index, item]));
          const replacements = new Map<number, string>();
          for (const range of patch.ranges) {
            const original = pending.get(range.index);
            if (!original || range.startLine < original.startLine || range.endLine > original.endLine) {
              throw new Error("Use each listed index once and stay inside its original line range.");
            }
            const quote = quotesFor([{ ...range, event: original.event }])[0]!;
            const size = quoteSize(quote);
            if (size > EVENT_QUOTE_LIMIT) throw new Error(
              `completed[${range.index}] lines ${range.startLine}-${range.endLine}: ${size} non-whitespace characters (maximum ${EVENT_QUOTE_LIMIT} per event). Select fewer lines.`,
            );
            pending.delete(range.index);
            replacements.set(range.index, quote);
          }
          if (pending.size) throw new Error("Submit every listed citation.");
          for (const [index, quote] of replacements) completed[index]!.quote = quote;
          return patch;
        },
      }, { professionalGuidance: false, includeAuthorRequest: false, maxTokens: Math.min(4096, this.ctx.client.defaults.maxTokens), recoverOutputLimit: true });
      totalUsage = {
        promptTokens: usage.promptTokens + repair.usage.promptTokens,
        completionTokens: usage.completionTokens + repair.usage.completionTokens,
        totalTokens: usage.totalTokens + repair.usage.totalTokens,
      };
    }
    return { plan: { ...result, completed, origin: "model-proposal", contentHash: chapterReviewContentHash(content, input.chapterNumber) }, usage: totalUsage };
  }

  /** Compile the governed context into a typed semantic chapter memo. */
  async planChapterMemo(input: PlanChapterMemoInput): Promise<ChapterMemo> {
    const language = input.language ?? "zh";

    const userMessage = buildPlannerUserMessage({
      chapterNumber: input.chapterNumber,
      book: input.book,
      contextPackage: input.contextPackage,
      currentInstruction: input.currentInstruction,
      readerRevision: input.readerRevision,
      readerFeedback: input.readerFeedback,
      replanningFeedback: input.replanningFeedback,
      lengthBudget: {
        target: input.lengthSpec.target,
        unit: input.lengthSpec.countingMode === "en_words" ? "words" : "字",
      },
      language,
    });

    const systemPrompt = getPlannerMemoSystemPrompt(language, input.autonomous);

    // One correction only: a memo that is still dense on resubmission is used as is.
    let densityChecked = false;
    const { result, usage } = await this.submitStructured(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
      {
        name: "submit_chapter_memo",
        label: "Submit chapter memo",
        description: "Submit the complete semantic chapter plan for host persistence.",
        parameters: ChapterMemoToolSchema,
        validate: (submitted) => {
          if (densityChecked) return submitted;
          densityChecked = true;
          const report = assessMemoDensity(submitted.body, language);
          // A memo whose figures sit in the beats is the shape the notes exist to prevent.
          if (report.notesMissing) throw Object.assign(new Error(memoNotesFeedback(language)), { code: "MEMO_NOTES_MISSING" });
          if (report.dense) throw Object.assign(new Error(memoDensityFeedback(report, language)), { code: "MEMO_TOO_DENSE" });
          return submitted;
        },
      },
{ temperature: 0.7, maxTokens: Math.min(8192, this.ctx.client.defaults.maxTokens) },
    );
    input.onUsage?.(usage);
    return ChapterMemoSchema.parse({
      chapter: input.chapterNumber,
      goal: result.goal,
      body: result.body,
      threadRefs: result.threadRefs,
    });
  }

  private renderIntentMarkdown(
    intent: ChapterIntent,
    memo: ChapterMemo,
  ): string {
    const memoBody = memo.body.trim();
    const threadRefsLine = memo.threadRefs.length > 0
      ? memo.threadRefs.map((id) => `- ${id}`).join("\n")
      : "- (none)";

    return [
      "# Chapter Intent",
      "",
      "## Goal",
      intent.goal,
      "",
      "## Chapter Memo",
      "### Thread Refs",
      threadRefsLine,
      "",
      "### Body",
      memoBody,
    ].join("\n");
  }
}
