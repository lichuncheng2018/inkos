import { CHARACTER_REACTION, CHAPTER_PLAN_DEVIATION, CHAPTER_STRUCTURE_ISSUE, PROCEDURE_DISPLACES_SCENE, PROSE_READABILITY, SCENE_STRUCTURE_ISSUE, type AuditResult, type PublicationReview } from "../agents/continuity.js";
import type { Observation } from "../models/observation.js";
import type { WriteChapterOutput } from "../agents/writer.js";
import type { ChapterMemo, ContextPackage } from "../models/input-governance.js";
import type { LengthSpec } from "../models/length-governance.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { countChapterLength } from "../utils/length-metrics.js";
import type { TextEditRange } from "../utils/text-range-edits.js";
import { renderMemoAsNarrativeBlock } from "../utils/narrative-control.js";
import { PROSE_LINT_ISSUE_PREFIX, proseLintIssues } from "../utils/prose-lint.js";

export interface ChapterReviewUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface ChapterReviewControlInput {
  readonly contextPackage: ContextPackage;
}

export interface ChapterReviewResult {
  readonly content: string;
  readonly wordCount: number;
  readonly review: AuditResult;
  readonly totalUsage: ChapterReviewUsage;
}

/** Older reviews and measured lint findings have only unlabelled excerpts. */
export function chapterEditRefs(item: Pick<Observation, "sourceRefs">) {
  const refs = item.sourceRefs ?? [];
  return refs.some(ref => ref.purpose) ? refs.filter(ref => ref.purpose === "repair") : refs;
}

export function chapterEditFinding(item: Observation): Observation {
  const refs = chapterEditRefs(item);
  return item.sourceRefs && refs !== item.sourceRefs ? { ...item, sourceRefs: refs } : item;
}

export function selectProseCleanupTargets(content: string, chapterNumber: number, review: AuditResult) {
  const sourceId = `chapter-${chapterNumber}`;
  const contentHash = chapterReviewContentHash(content, chapterNumber);
  const ranges: TextEditRange[] = [];
  const findings = review.observations.flatMap((observation) => {
    const { code, assessment, category, targetHash } = observation;
    const isLocalIssue = code === PROCEDURE_DISPLACES_SCENE || code === PROSE_READABILITY || code.startsWith(`${PROSE_READABILITY}-`);
    if (!isLocalIssue || assessment !== "issue" || (category && category !== "quality") || (targetHash && targetHash !== contentHash)) return [];
    const evidence = chapterEditRefs(observation).flatMap(({ sourceId: id, quote }) => {
      if (id !== sourceId || !quote.trim()) return [];
      const start = content.indexOf(quote);
      // The stored quote has no line number. If it has several matches, we cannot bind the intended passage.
      if (start < 0 || content.indexOf(quote, start + 1) !== -1) return [];
      const startLine = content.slice(0, start).split("\n").length;
      ranges.push({ startLine, endLine: startLine + quote.split("\n").length - 1 });
      return [quote];
    });
    return evidence.length ? [{ ...observation, evidence }] : [];
  });
  return { findings, targetLines: mergeReviewRanges(ranges) };
}

export type ChapterReviewRoute = "local" | "structural" | "canon" | "execution" | "subjective" | "ignore";

const DIALOGUE_ENDING = `${PROSE_READABILITY}-dialogue-ending`;
const OPENING_SPEAKER = `${PROSE_READABILITY}-opening-speaker`;
const LINT_DIALOGUE_ENDING = `${PROSE_LINT_ISSUE_PREFIX}dialogue-ending`;

/**
 * Broken character reactions, clarity, voice and punctuation stay local edits, but
 * they still block save. Wording nits, payoff polish and reply taste do not.
 */
export function isPublicationBlockingProse(code: string): boolean {
  if (code === CHARACTER_REACTION || code === DIALOGUE_ENDING || code === LINT_DIALOGUE_ENDING || code === OPENING_SPEAKER) return true;
  if (code === `${PROSE_READABILITY}-clarity` || code.startsWith(`${PROSE_READABILITY}-clarity-`)) return true;
  if (code === `${PROSE_READABILITY}-voice` || code.startsWith(`${PROSE_READABILITY}-voice-`)) return true;
  return false;
}

/** A blocker cited only inside the approved opening cannot be repaired in place. */
export function isLockedOpeningProseAdvice(
  observation: Pick<Observation, "code" | "sourceRefs">,
  content: string,
  chapter: number,
  approvedOpening?: string,
): boolean {
  if (!approvedOpening || !content.startsWith(approvedOpening) || (!isPublicationBlockingProse(observation.code) && observation.code !== PROCEDURE_DISPLACES_SCENE)) {
    return false;
  }
  const source = `chapter-${chapter}`;
  const refs = chapterEditRefs(observation).filter((ref) =>
    (ref.sourceId === source || ref.sourceId === `${source}-opening`) && ref.quote.trim());
  if (!refs.length) return false;
  const rest = content.slice(approvedOpening.length);
  return refs.every((ref) => approvedOpening.includes(ref.quote) && !rest.includes(ref.quote));
}

/** Route evidence-backed review findings without allowing one class to impersonate another. */
export function routeChapterReviewFinding(observation: Observation): ChapterReviewRoute {
  if (observation.assessment === "resolved" || observation.assessment === "unavailable") return "ignore";
  if (observation.category === "execution") return "execution";
  if (observation.code === CHAPTER_PLAN_DEVIATION || observation.category === "scope") return "canon";
  if (observation.code === PROCEDURE_DISPLACES_SCENE || observation.code === PROSE_READABILITY || observation.code.startsWith(`${PROSE_READABILITY}-`)) return "local";
  if (observation.code === CHAPTER_STRUCTURE_ISSUE || observation.code === SCENE_STRUCTURE_ISSUE) return "structural";
  if (observation.assessment === "issue" || observation.assessment === "observation") return "subjective";
  return "ignore";
}

/** Select only chapter/scene structural findings with unambiguous current-draft evidence. */
export function selectStructuralReviewTargets(content: string, chapterNumber: number, review: AuditResult) {
  const findings = selectStructuralReviewFindings(content, chapterNumber, review);
  const lines = findings.flatMap(({ evidence }) => evidence.flatMap((quote) => {
    const start = content.indexOf(quote);
    const startLine = content.slice(0, start).split("\n").length;
    return [{ startLine, endLine: startLine + quote.split("\n").length - 1 }];
  }));
  return { findings, targetLines: mergeReviewRanges(lines) };
}

export function selectChapterCleanupTargets(content: string, chapterNumber: number, review: AuditResult) {
  const scenes = selectStructuralReviewTargets(content, chapterNumber, review);
  const prose = selectProseCleanupTargets(content, chapterNumber, review);
  return {
    findings: [...scenes.findings, ...prose.findings],
    targetLines: mergeReviewRanges([...scenes.targetLines, ...prose.targetLines]),
    cleanupQuotes: prose.findings.flatMap(finding => finding.evidence),
    restructureScenes: scenes.findings.length > 0,
  };
}

function mergeReviewRanges(ranges: readonly TextEditRange[]): TextEditRange[] {
  const targetLines: TextEditRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.startLine - b.startLine)) {
    const previous = targetLines.at(-1);
    if (previous && range.startLine <= previous.endLine) previous.endLine = Math.max(previous.endLine, range.endLine);
    else targetLines.push({ ...range });
  }
  return targetLines;
}

/** Return only structural issues with unambiguous evidence in this exact draft. */
export function selectStructuralReviewFindings(content: string, chapterNumber: number, review: AuditResult) {
  const sourceId = `chapter-${chapterNumber}`;
  const contentHash = chapterReviewContentHash(content, chapterNumber);
  const findings = review.observations.flatMap((observation) => {
    if (routeChapterReviewFinding(observation) !== "structural" || observation.assessment !== "issue" || (observation.targetHash && observation.targetHash !== contentHash)) return [];
    const evidence = chapterEditRefs(observation).flatMap(({ sourceId: id, quote }) => {
      const start = content.indexOf(quote);
      if (id !== sourceId || !quote.trim() || start < 0 || start !== content.lastIndexOf(quote)) return [];
      return [quote];
    });
    return evidence.length ? [{ ...observation, evidence }] : [];
  });
  return findings;
}

/** Preserve a cited structural issue as a save blocker even when its repeated quote cannot target a safe edit. */
export function selectStructuralReviewIssues(content: string, chapterNumber: number, review: AuditResult) {
  const sourceId = `chapter-${chapterNumber}`;
  const contentHash = chapterReviewContentHash(content, chapterNumber);
  return review.observations.flatMap((observation) => {
    if (routeChapterReviewFinding(observation) !== "structural" || observation.assessment !== "issue"
      || (observation.targetHash && observation.targetHash !== contentHash)) return [];
    const evidence = chapterEditRefs(observation).flatMap(({ sourceId: id, quote }) =>
      id === sourceId && quote.trim() && content.includes(quote) ? [quote] : []);
    return evidence.length ? [{ ...observation, evidence: [...new Set(evidence)] }] : [];
  });
}

export async function reviewChapterDraft(params: {
  readonly book: Pick<{ genre: string }, "genre">;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly output: Pick<WriteChapterOutput, "content">;
  readonly approvedOpening?: string;
  readonly controlInput: ChapterReviewControlInput;
  readonly chapterMemo?: ChapterMemo;
  readonly planOnly?: boolean;
  readonly autonomous?: boolean;
  readonly publication?: PublicationReview;
  readonly priorFindings?: readonly Observation[];
  readonly lengthSpec: LengthSpec;
  readonly initialUsage: ChapterReviewUsage;
  readonly auditor: {
    auditChapter: (
      bookDir: string,
      chapterContent: string,
      chapterNumber: number,
      genre: string | undefined,
      options: {
        readonly language: "zh" | "en";
        readonly contextPackage: ContextPackage;
        readonly temperature?: number;
        readonly chapterMemo?: ChapterMemo;
        readonly planOnly?: boolean;
        readonly autonomous?: boolean;
        readonly publication?: PublicationReview;
        readonly priorFindings?: readonly Observation[];
      },
    ) => Promise<AuditResult>;
  };
  readonly assertNotEmpty: (content: string) => void;
  readonly addUsage: (left: ChapterReviewUsage, right?: ChapterReviewUsage) => ChapterReviewUsage;
}): Promise<ChapterReviewResult> {
  const content = params.output.content;
  params.assertNotEmpty(content);
  const wordCount = countChapterLength(content, params.lengthSpec.countingMode);
  let modelReview: AuditResult;
  try {
    modelReview = await params.auditor.auditChapter(
      params.bookDir,
      content,
      params.chapterNumber,
      params.book.genre,
      {
        language: params.lengthSpec.countingMode === "en_words" ? "en" : "zh",
        contextPackage: params.controlInput.contextPackage,
        temperature: 0.3,
        chapterMemo: params.chapterMemo,
        planOnly: params.planOnly,
        autonomous: params.autonomous,
        publication: params.publication,
        priorFindings: params.priorFindings,
      },
    );
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    const isEnglish = params.lengthSpec.countingMode === "en_words";
    modelReview = {
      unavailable: true,
      observations: [{
        code: "review-unavailable",
        summary: isEnglish
          ? `Review observation was unavailable: ${String(error)}`
          : `审稿观察暂不可用：${String(error)}`,
        evidence: [],
      }],
      summary: isEnglish ? "Review unavailable" : "审稿暂不可用",
    };
  }
  const totalUsage = params.addUsage(params.initialUsage, modelReview.tokenUsage);
  if (!modelReview.unavailable && !params.planOnly && params.lengthSpec.countingMode !== "en_words") {
    // What can be measured without a model goes into the same repair loop as the
    // review's own prose findings, instead of being reported after the chapter is saved.
    // A reviewer that echoes an earlier measured finding is replaced by a fresh measurement.
    const notes = params.chapterMemo ? renderMemoAsNarrativeBlock(params.chapterMemo, "zh").notes : undefined;
    modelReview = { ...modelReview, observations: [
      ...modelReview.observations.filter((item) => !item.code.startsWith(PROSE_LINT_ISSUE_PREFIX)),
      ...proseLintIssues(content, {
        language: "zh", sourceId: `chapter-${params.chapterNumber}`,
        approvedOpening: params.approvedOpening,
        targetHash: chapterReviewContentHash(content, params.chapterNumber), notes,
      }),
    ] };
  }
  return {
    content,
    wordCount,
    review: modelReview,
    totalUsage,
  };
}
