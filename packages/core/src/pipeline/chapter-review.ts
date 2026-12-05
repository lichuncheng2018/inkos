import { CHAPTER_CAUSALITY, CHAPTER_PLAN_DEVIATION, CHAPTER_STRUCTURE_ISSUE, PROCEDURE_DISPLACES_SCENE, PROSE_READABILITY, SCENE_STRUCTURE_ISSUE, type AuditResult, type PublicationReview } from "../agents/continuity.js";
import type { Observation } from "../models/observation.js";
import type { WriteChapterOutput } from "../agents/writer.js";
import type { ChapterMemo, ContextPackage } from "../models/input-governance.js";
import type { LengthSpec } from "../models/length-governance.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { countChapterLength } from "../utils/length-metrics.js";
import type { TextEditRange } from "../utils/text-range-edits.js";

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

export function selectProseCleanupTargets(content: string, chapterNumber: number, review: AuditResult) {
  const sourceId = `chapter-${chapterNumber}`;
  const contentHash = chapterReviewContentHash(content, chapterNumber);
  const ranges: TextEditRange[] = [];
  const findings = review.observations.flatMap((observation) => {
    const { code, assessment, category, targetHash } = observation;
    const isLocalIssue = code === PROCEDURE_DISPLACES_SCENE || code === PROSE_READABILITY || code.startsWith(`${PROSE_READABILITY}-`);
    if (!isLocalIssue || assessment !== "issue" || (category && category !== "quality") || (targetHash && targetHash !== contentHash)) return [];
    const evidence = (observation.sourceRefs ?? []).flatMap(({ sourceId: id, quote }) => {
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

export type ChapterReviewRoute = "local" | "structural" | "causal" | "canon" | "execution" | "subjective" | "ignore";

export function isCausalityDetail(observation: Pick<Observation, "code">): boolean {
  return observation.code.startsWith(`${CHAPTER_CAUSALITY}-`);
}

/** Route evidence-backed review findings without allowing one class to impersonate another. */
export function routeChapterReviewFinding(observation: Observation): ChapterReviewRoute {
  if (observation.assessment === "resolved" || observation.assessment === "unavailable") return "ignore";
  if (observation.category === "execution") return "execution";
  if (observation.code === CHAPTER_PLAN_DEVIATION || observation.category === "scope") return "canon";
  if (observation.code === PROCEDURE_DISPLACES_SCENE || observation.code === PROSE_READABILITY || observation.code.startsWith(`${PROSE_READABILITY}-`)) return "local";
  if (observation.code === CHAPTER_STRUCTURE_ISSUE || observation.code === SCENE_STRUCTURE_ISSUE) return "structural";
  // A causal gap is repaired in place. It must not trigger a scene restructure.
  if (isCausalityDetail(observation)) return "causal";
  if (observation.code === CHAPTER_CAUSALITY) return "ignore";
  if (observation.assessment === "issue" || observation.assessment === "observation") return "subjective";
  return "ignore";
}

/** Bind a cited reference to its passage, preferring the reviewer's own line range over a repeated quote. */
function locateCitedPassage(content: string, reference: { quote: string; startLine?: number; endLine?: number }) {
  const lines = content.split(/\r?\n/u);
  if (reference.startLine !== undefined && reference.endLine !== undefined
    && reference.startLine >= 1 && reference.endLine >= reference.startLine && reference.endLine <= lines.length) {
    const quote = lines.slice(reference.startLine - 1, reference.endLine).join("\n");
    if (quote === reference.quote) return { quote, startLine: reference.startLine, endLine: reference.endLine };
  }
  const start = content.indexOf(reference.quote);
  if (start < 0 || content.indexOf(reference.quote, start + 1) !== -1) return undefined;
  const startLine = content.slice(0, start).split("\n").length;
  return { quote: reference.quote, startLine, endLine: startLine + reference.quote.split("\n").length - 1 };
}

/** Select causal findings and split the ones whose cited passage cannot be bound to a safe edit. */
export function selectCausalReviewTargets(content: string, chapterNumber: number, review: AuditResult) {
  const sourceId = `chapter-${chapterNumber}`;
  const contentHash = chapterReviewContentHash(content, chapterNumber);
  const findings: Array<Observation & { evidence: string[] }> = [];
  const untargeted: Observation[] = [];
  const ranges: TextEditRange[] = [];
  for (const observation of review.observations) {
    if (routeChapterReviewFinding(observation) !== "causal" || observation.assessment !== "issue"
      || (observation.targetHash && observation.targetHash !== contentHash)) continue;
    const located = (observation.sourceRefs ?? []).flatMap((reference) =>
      reference.sourceId === sourceId && reference.quote.trim() ? [locateCitedPassage(content, reference)].filter(Boolean) : []);
    if (!located.length) { untargeted.push(observation); continue; }
    for (const passage of located) ranges.push({ startLine: passage!.startLine, endLine: passage!.endLine });
    findings.push({ ...observation, evidence: located.map(passage => passage!.quote) });
  }
  return { findings, untargeted, targetLines: mergeReviewRanges(ranges) };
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
  const causal = selectCausalReviewTargets(content, chapterNumber, review);
  return {
    findings: [...scenes.findings, ...causal.findings, ...prose.findings],
    targetLines: mergeReviewRanges([...scenes.targetLines, ...causal.targetLines, ...prose.targetLines]),
    cleanupQuotes: prose.findings.flatMap(finding => finding.evidence),
    restructureScenes: scenes.findings.length > 0,
    untargetedCausal: causal.untargeted,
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
    const evidence = (observation.sourceRefs ?? []).flatMap(({ sourceId: id, quote }) => {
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
    const evidence = (observation.sourceRefs ?? []).flatMap(({ sourceId: id, quote }) =>
      id === sourceId && quote.trim() && content.includes(quote) ? [quote] : []);
    return evidence.length ? [{ ...observation, evidence: [...new Set(evidence)] }] : [];
  });
}

export async function reviewChapterDraft(params: {
  readonly book: Pick<{ genre: string }, "genre">;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly output: Pick<WriteChapterOutput, "content">;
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
  return {
    content,
    wordCount,
    review: modelReview,
    totalUsage: params.addUsage(params.initialUsage, modelReview.tokenUsage),
  };
}
