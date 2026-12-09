import { CHAPTER_CANON, CHAPTER_LENGTH_FIT, CHAPTER_OUTCOME, CHAPTER_PLAN_DEVIATION, CHAPTER_TIMELINE, OPENING_QUALITY, type AuditResult, type PublicationReview } from "../agents/continuity.js";
import type { ChapterDraft, TokenUsage } from "../agents/writer.js";
import type { LengthSpec } from "../models/length-governance.js";
import type { Observation } from "../models/observation.js";
import { countChapterLength, chapterLengthDelivery } from "../utils/length-metrics.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { routeChapterReviewFinding } from "./chapter-review.js";
import type { TextEditRange } from "../utils/text-range-edits.js";

export function autonomousChapterRange(length: LengthSpec) {
  return { minimum: length.minChapterLength ?? Math.round(length.target * 0.75),
    maximum: length.maxChapterLength ?? Math.round(length.target * 1.25) };
}

const ZERO_USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

export async function produceAutonomousChapter(input: {
  chapter: number;
  length: LengthSpec;
  initial: () => Promise<ChapterDraft>;
  extend: (draft: ChapterDraft, minimum: number, maximum: number) => Promise<{ content?: string; reason?: string; tokenUsage: TokenUsage }>;
  review: (content: string, publication: PublicationReview, prior?: readonly Observation[]) => Promise<AuditResult>;
  previousChapter?: string;
  approvedOpening?: string;
  revise: (draft: ChapterDraft, issues: readonly Observation[], targetText: string | undefined, targetLines: readonly TextEditRange[] | undefined) => Promise<{
    revisedContent: string; tokenUsage?: TokenUsage;
    /** Set when the revision could not run or could not bind every cited passage. */
    unavailable?: string; unavailableCause?: unknown;
  }>;
  record: (draft: ChapterDraft, rank?: number, audit?: AuditResult) => Promise<void>;
  addUsage: (sum: TokenUsage, usage?: TokenUsage) => TokenUsage;
  resumedReview?: AuditResult;
  signal?: AbortSignal;
}): Promise<{ draft: ChapterDraft; audit: AuditResult; writerCount: number; usage: TokenUsage }> {
  let draft = await input.initial();
  let usage = input.addUsage(ZERO_USAGE, draft.tokenUsage);
  const count = (content: string) => countChapterLength(content, input.length.countingMode);
  const writerCount = count(draft.content);
  const { minimum, maximum } = autonomousChapterRange(input.length);
  let endingReason: string | undefined;
  if (writerCount < minimum && !input.resumedReview) {
    const original = draft;
    const extension = await input.extend(draft, minimum, maximum);
    usage = input.addUsage(usage, extension.tokenUsage);
    endingReason = extension.reason;
    const addition = extension.content?.startsWith(original.content)
      ? extension.content.slice(original.content.length).trim() : extension.content;
    if (addition && !original.content.includes(addition)) {
      draft = { ...draft, content: original.content + "\n\n" + addition };
      await input.record(draft);
    }
  }

  let prior: readonly Observation[] | undefined;
  let beforeLocalCleanup: { draft: ChapterDraft; audit: AuditResult } | undefined;
  let previousRank: number | undefined;
  let previousBlockingCount: number | undefined;
  for (let attempt = 0; attempt <= 2; attempt++) {
    input.signal?.throwIfAborted();
    const hash = chapterReviewContentHash(draft.content, input.chapter);
    const currentCount = count(draft.content);
    const publication = { previousChapter: input.previousChapter,
      ...(currentCount > maximum ? { excess: { actual: currentCount, maximum } } : {}) };
    // Reuse a published-quality review only under the same review method and inputs.
    // 7: reviews now carry the measured prose issues, so an older review is not reused.
    const publicationReviewKey = JSON.stringify([
      7,
      publication.previousChapter ? chapterReviewContentHash(publication.previousChapter, input.chapter - 1) : null,
      publication.excess ?? null,
    ]);
    const required = [CHAPTER_CANON, CHAPTER_OUTCOME, ...(input.chapter === 1 ? [OPENING_QUALITY] : []),
      ...(publication.previousChapter ? [CHAPTER_TIMELINE] : []), ...(publication.excess ? [CHAPTER_LENGTH_FIT] : [])];
    const missingChecks = (review: AuditResult) => required.filter(code => !review.observations.some(item =>
      item.code === code && (item.assessment === "resolved" || item.assessment === "issue") && item.targetHash === hash));
    const complete = (review: AuditResult) => !review.unavailable && review.reviewedContentHash === hash
      && missingChecks(review).length === 0
      && !review.observations.some(item => item.assessment === "unavailable");
    let audit = attempt === 0 && input.resumedReview && complete(input.resumedReview)
      && input.resumedReview.publicationReviewKey === publicationReviewKey
      ? input.resumedReview : await input.review(draft.content, publication, prior);
    usage = input.addUsage(usage, audit.tokenUsage);
    // A review that answered some required checks but dropped others is a model
    // slip, not a verdict on the chapter. Ask once more before pausing production.
    if (!complete(audit) && !audit.unavailable && audit.reviewedContentHash === hash && missingChecks(audit).length > 0) {
      const recheck = await input.review(draft.content, publication, prior);
      usage = input.addUsage(usage, recheck.tokenUsage);
      audit = recheck;
    }
    const unavailable = !complete(audit);
    if (unavailable) {
      const reason = audit.observations.find(item => item.assessment === "unavailable" || item.code === "review-unavailable")?.summary
        ?? (audit.reviewedContentHash !== hash ? "The review does not match the current prose." : "Unverified publication checks: " + missingChecks(audit).join(", "));
      throw Object.assign(new Error(reason), {
        code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE", pauseProduction: true,
      });
    }
    const issues = audit.observations.filter(item => item.assessment === "issue");
    const hardFailure = chapterLengthDelivery(currentCount, input.length)?.status === "needs_revision";
    const blockingIssues = issues.filter(item => item.code === CHAPTER_PLAN_DEVIATION
      || (required.includes(item.code) && item.code !== CHAPTER_LENGTH_FIT));
    const blockingCount = blockingIssues.length + (hardFailure ? 1 : 0);
    const blocking = blockingCount > 0;
    const rank = issues.reduce((total, item) => total + (item.code === CHAPTER_PLAN_DEVIATION
      || (required.includes(item.code) && item.code !== CHAPTER_LENGTH_FIT) ? 100 : 1), hardFailure ? 10 : 0);
    await input.record(draft, rank, { ...audit, publicationReviewKey });
    if (!issues.length && !hardFailure) {
      const lengthFinding = audit.observations.find(item => item.code === CHAPTER_LENGTH_FIT);
      const rationale = lengthFinding?.summary ?? endingReason ?? audit.summary;
      const lengthException: Observation[] = currentCount < minimum || currentCount > maximum ? [{
        code: currentCount < minimum ? "chapter-length-short-exception" : "chapter-length-long-exception",
        category: "quality", assessment: "observation", targetHash: hash, evidence: [], origin: "production",
        ...(lengthFinding?.sourceRefs ? { sourceRefs: lengthFinding.sourceRefs } : {}),
        summary: input.length.countingMode === "en_words"
          ? `Natural length accepted after review (${currentCount} words, usual range ${minimum}–${maximum}). ${rationale}`
          : `审核后接受自然篇幅（${currentCount} 字，常规 ${minimum}–${maximum} 字）。${rationale}`,
      }] : [];
      return { draft, audit: { ...audit, observations: [...audit.observations, ...lengthException] }, writerCount, usage };
    }

    if (beforeLocalCleanup && blocking) {
      const originalAudit = beforeLocalCleanup.audit;
      const summary = input.length.countingMode === "en_words"
        ? "Local cleanup introduced a publication blocker. The previously reviewed draft was kept."
        : "定点润色引入了会阻止保存的问题，已退回原先审过的稿件。";
      return { draft: beforeLocalCleanup.draft, audit: { ...originalAudit, observations: [...originalAudit.observations, {
        code: "revision-reverted", category: "execution", assessment: "observation", origin: "production",
        targetHash: originalAudit.reviewedContentHash, evidence: [], summary,
      }] }, writerCount, usage };
    }

    // The reviser reads the whole numbered chapter and selects the ranges the
    // findings actually need, so the host no longer pins a repair to the cited
    // lines. An author-approved opening is the one thing it must not touch, so
    // that case keeps the host-computed scope that protects it.
    const pinned = Boolean(input.approvedOpening) && draft.content.startsWith(input.approvedOpening!);
    const targetLines = pinned ? revisionRanges(draft.content, issues, input.chapter, input.length, input.approvedOpening) : undefined;
    const targetText = pinned && !targetLines ? revisionPassage(draft.content, issues, input.chapter, input.length, input.approvedOpening) : undefined;
    const detail = issues.map(item => item.summary).join("\n") || `Explicit length bounds were missed (${currentCount}).`;
    if (attempt === 0) {
      if (pinned && !targetText && !targetLines) {
        throw Object.assign(new Error(detail), { code: "CHAPTER_QUALITY_REJECTED", pauseProduction: true });
      }
    } else {
      // One revision has already run. Every publication check now passes and only
      // non-blocking polish remains, so the chapter is publishable.
      if (!blocking) return { draft, audit, writerCount, usage };
      const improved = previousRank !== undefined
        && (rank < previousRank || blockingCount < (previousBlockingCount ?? Infinity));
      if (attempt === 2 || !improved || (pinned && !targetText && !targetLines)) {
        throw Object.assign(new Error(detail), { code: "CHAPTER_QUALITY_REJECTED", pauseProduction: true });
      }
    }
    if (!blocking && issues.every(item => routeChapterReviewFinding(item) === "local")) {
      beforeLocalCleanup = { draft, audit };
    }
    prior = issues;
    previousRank = rank;
    previousBlockingCount = blockingCount;
    const revised = await input.revise(draft, issues, targetText, targetLines);
    usage = input.addUsage(usage, revised.tokenUsage);
    if (revised.unavailable) {
      // A revision that could not run is not a reason to lose a draft that passed every publication check.
      // A canon, outcome, opening, timeline or length failure still stops production.
      if (blocking) {
        throw Object.assign(new Error(revised.unavailable), {
          code: "CHAPTER_REVISION_UNAVAILABLE", pauseProduction: true, cause: revised.unavailableCause,
        });
      }
      return {
        draft,
        audit: { ...audit, observations: [...audit.observations, {
          code: "revision-unavailable", category: "execution", assessment: "unavailable",
          targetHash: hash, evidence: [], summary: revised.unavailable,
        }] },
        writerCount, usage,
      };
    }
    draft = { ...draft, content: revised.revisedContent };
    endingReason = undefined;
  }
  throw new Error("Chapter review attempts exhausted.");
}

/** Line range of the reviewed opening that a focused repair must leave untouched. */
function protectedOpeningEndLine(content: string, issues: readonly Observation[], chapter: number, length: LengthSpec, approvedOpening?: string): number {
  if (chapter !== 1) return 0;
  if (approvedOpening && content.startsWith(approvedOpening)) {
    return approvedOpening.split(/\r?\n/u).length;
  }
  if (issues.some(item => item.code === OPENING_QUALITY || item.code === CHAPTER_CANON)) return 0;
  // Preserve the paragraph containing the end of the reviewed opening.
  let offset = 0;
  for (const paragraph of content.split(/\n\n+/u)) {
    offset = content.indexOf(paragraph, offset) + paragraph.length;
    if (countChapterLength(content.slice(0, offset), length.countingMode) >= 500) break;
  }
  return content.slice(0, offset).split(/\r?\n/u).length;
}

/**
 * Bind every finding to the passage it actually cites, so a repair touches only
 * what the review questioned. The previous bounding box from the first to the
 * last citation let an untouched exchange be rewritten as collateral damage.
 * Returns undefined when any finding cannot be bound; the caller then falls
 * back to the wider passage.
 */
function revisionRanges(content: string, issues: readonly Observation[], chapter: number, length: LengthSpec, approvedOpening?: string): readonly TextEditRange[] | undefined {
  const source = `chapter-${chapter}`;
  const lines = content.split(/\r?\n/u);
  const lineCount = (offset: number) => content.slice(0, offset).split(/\r?\n/u).length;
  const locate = (ref: { quote: string; startLine?: number; endLine?: number }): TextEditRange | undefined => {
    if (ref.startLine !== undefined && ref.endLine !== undefined && ref.startLine >= 1
      && ref.endLine >= ref.startLine && ref.endLine <= lines.length
      && lines.slice(ref.startLine - 1, ref.endLine).join("\n") === ref.quote) {
      return { startLine: ref.startLine, endLine: ref.endLine };
    }
    const start = content.indexOf(ref.quote);
    if (!ref.quote || start < 0 || content.indexOf(ref.quote, start + 1) >= 0) return undefined;
    const startLine = lineCount(start);
    return { startLine, endLine: startLine + ref.quote.split(/\r?\n/u).length - 1 };
  };

  const cited: TextEditRange[] = [];
  for (const issue of issues) {
    const refs = (issue.sourceRefs ?? []).filter(ref => ref.sourceId === source || ref.sourceId === source + "-opening");
    // A finding with nothing to bind cannot be repaired in place.
    if (!refs.length) return undefined;
    for (const ref of issue.code === CHAPTER_TIMELINE ? refs.slice(0, 1) : refs) {
      const range = locate(ref);
      if (!range) return undefined;
      cited.push(range);
    }
  }
  if (!cited.length) return undefined;
  // A length miss needs room the cited passages may not have. Keep the wider
  // passage for it rather than failing on an impossible replacement budget.
  const { minimum, maximum } = autonomousChapterRange(length);
  const currentLength = countChapterLength(content, length.countingMode);
  if (currentLength < minimum || currentLength > maximum) return undefined;

  const merged: TextEditRange[] = [];
  for (const range of [...cited].sort((a, b) => a.startLine - b.startLine)) {
    const previous = merged.at(-1);
    if (previous && range.startLine <= previous.endLine) previous.endLine = Math.max(previous.endLine, range.endLine);
    else merged.push({ ...range });
  }
  if (issues.some(item => item.code === CHAPTER_OUTCOME || item.code === "story-structure")) {
    // An outcome or structure finding is about how the chapter lands, so the tail stays editable.
    const last = merged.at(-1)!;
    last.endLine = lines.length;
  }
  const protectedEnd = protectedOpeningEndLine(content, issues, chapter, length, approvedOpening);
  if (protectedEnd > 0) {
    for (const range of merged) {
      range.startLine = Math.max(range.startLine, protectedEnd + 1);
      // Dropping the range would silently leave its finding unrepaired.
      if (range.startLine > range.endLine) return undefined;
    }
  }
  return merged.length ? merged : undefined;
}

function revisionPassage(content: string, issues: readonly Observation[], chapter: number, length: LengthSpec, approvedOpening?: string): string | undefined {
  const source = `chapter-${chapter}`;
  const lines = content.split(/\r?\n/u);
  const lineOffsets: number[] = [];
  for (let offset = 0, index = 0; index < lines.length; index += 1) {
    lineOffsets.push(offset);
    offset += lines[index]!.length + 1;
  }
  const cited = issues.flatMap(item => {
    const refs = item.sourceRefs ?? [];
    const passages = item.code === CHAPTER_TIMELINE ? refs.slice(0, 1) : refs;
    return passages.filter(ref => ref.sourceId === source || ref.sourceId === source + "-opening").map(ref => ref);
  });
  const positions = cited.flatMap(ref => {
    // Prefer the reviewer's own line range so a repeated quote still binds to the cited passage.
    if (ref.startLine !== undefined && ref.endLine !== undefined && ref.startLine >= 1 && ref.endLine <= lines.length
      && lines.slice(ref.startLine - 1, ref.endLine).join("\n") === ref.quote) {
      const start = lineOffsets[ref.startLine - 1]!;
      return [{ start, end: start + ref.quote.length }];
    }
    const start = content.indexOf(ref.quote);
    return start >= 0 && content.indexOf(ref.quote, start + 1) < 0 ? [{ start, end: start + ref.quote.length }] : [];
  });
  if (!positions.length) return undefined;
  let start = Math.min(...positions.map(item => item.start));
  let end = Math.max(...positions.map(item => item.end));
  if (issues.some(item => item.code === CHAPTER_OUTCOME || item.code === "story-structure")) end = content.length;
  if (chapter === 1 && approvedOpening && content.startsWith(approvedOpening)) {
    start = Math.max(start, approvedOpening.length);
  } else if (chapter === 1 && !issues.some(item => item.code === OPENING_QUALITY || item.code === CHAPTER_CANON)) {
    // Preserve the paragraph containing the end of the reviewed opening.
    let offset = 0;
    for (const paragraph of content.split(/\n\n+/u)) {
      const paragraphEnd = content.indexOf(paragraph, offset) + paragraph.length;
      offset = paragraphEnd;
      if (countChapterLength(content.slice(0, offset), length.countingMode) >= 500) break;
    }
    start = Math.max(start, offset);
  }
  const target = content.slice(start, end).trim();
  if (!target || content.indexOf(target) !== content.lastIndexOf(target)) return undefined;
  return target;
}
