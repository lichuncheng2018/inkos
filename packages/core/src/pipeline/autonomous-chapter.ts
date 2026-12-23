import { CHARACTER_REACTION, changedChapterLines, CHAPTER_CANON, CHAPTER_DECISION, CHAPTER_LENGTH_FIT, CHAPTER_OUTCOME, STORY_STRUCTURE, CHAPTER_PLAN_DEVIATION, CHAPTER_TIMELINE, DIALOGUE_REPLY, OPENING_QUALITY, type AuditResult, type PublicationReview } from "../agents/continuity.js";
import type { ChapterDraft, TokenUsage } from "../agents/writer.js";
import type { LengthSpec } from "../models/length-governance.js";
import type { Observation } from "../models/observation.js";
import { countChapterLength, chapterLengthDelivery } from "../utils/length-metrics.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { chapterEditFinding, chapterEditRefs, isLockedOpeningProseAdvice, isPublicationBlockingProse, routeChapterReviewFinding, selectProseCleanupTargets } from "./chapter-review.js";
import type { TextEditRange } from "../utils/text-range-edits.js";

export function autonomousChapterRange(length: LengthSpec) {
  return { minimum: length.minChapterLength ?? Math.round(length.target * 0.75),
    maximum: length.maxChapterLength ?? Math.round(length.target * 1.25) };
}

const ZERO_USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
export const FOCUSED_REPAIR_SHARE = 0.5;
// Both saved chapter reviews and interrupted review steps must use the same checks.
export const PUBLICATION_REVIEW_VERSION = 14;

/** Use the same cost for a finding during drafting and final review. */
export function publicationIssueRank(issues: readonly Observation[], required: readonly string[], hardFailure = false) {
  const blockingIssues = issues.filter(item => item.code === CHAPTER_PLAN_DEVIATION
    || isPublicationBlockingProse(item.code)
    || (required.includes(item.code) && item.code !== CHAPTER_LENGTH_FIT));
  const rank = blockingIssues.length * 100 + (issues.length - blockingIssues.length) + (hardFailure ? 10 : 0);
  return { blockingIssues, rank };
}

export function publicationChecks(chapter: number, length: LengthSpec, content: string, previousChapter?: string) {
  const { maximum } = autonomousChapterRange(length);
  const actual = countChapterLength(content, length.countingMode);
  const publication = { previousChapter, ...(actual > maximum ? { excess: { actual, maximum } } : {}) };
  const hash = chapterReviewContentHash(content, chapter);
  const required = [CHAPTER_CANON, CHAPTER_DECISION, CHARACTER_REACTION, CHAPTER_OUTCOME, STORY_STRUCTURE, ...(chapter === 1 ? [OPENING_QUALITY] : []),
    ...(previousChapter ? [CHAPTER_TIMELINE] : []), ...(publication.excess ? [CHAPTER_LENGTH_FIT] : [])];
  const missingChecks = (review: AuditResult) => required.filter(code => !review.observations.some(item =>
    item.code === code && (item.assessment === "resolved" || item.assessment === "issue") && item.targetHash === hash));
  const publicationReviewKey = JSON.stringify([PUBLICATION_REVIEW_VERSION,
    previousChapter ? chapterReviewContentHash(previousChapter, chapter - 1) : null,
    publication.excess ?? null,
  ]);
  return { publication, publicationReviewKey, hash, required, missingChecks, actual };
}

// A pass on an earlier version is weak evidence when most paragraphs were
// rewritten or removed. Count both directions to catch substantial deletions.
export function substantialChapterEdit(before: string, after: string) {
  const mostlyChanged = (from: string, to: string) =>
    changedChapterLines(from, to).length * 2 >= to.split(/\r?\n/u).filter(line => line.trim()).length;
  return before !== after && (mostlyChanged(before, after) || mostlyChanged(after, before));
}

export function chapterReviewBaseline(content: string, chapter: number, audit: AuditResult): PublicationReview["baseline"] {
  const hash = chapterReviewContentHash(content, chapter);
  if (audit.unavailable || audit.reviewedContentHash !== hash) return undefined;
  const passed = audit.observations.filter(item => item.assessment === "resolved" && item.targetHash === hash
    && !audit.observations.some(other => other.code === item.code && other.assessment === "issue"))
    .map(({ code, summary }) => ({ code, summary }));
  return passed.length ? { content, passed } : undefined;
}

export async function produceAutonomousChapter(input: {
  chapter: number;
  length: LengthSpec;
  initial: () => Promise<ChapterDraft>;
  extend: (draft: ChapterDraft, minimum: number, maximum: number) => Promise<{ content?: string; reason?: string; tokenUsage: TokenUsage }>;
  review: (content: string, publication: PublicationReview, prior?: readonly Observation[], title?: string) => Promise<AuditResult>;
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
  let baseline: PublicationReview["baseline"];
  let beforeLocalCleanup: { draft: ChapterDraft; audit: AuditResult } | undefined;
  let previousRank: number | undefined;
  let previousBlockingCount: number | undefined;
  const attemptedDrafts = new Set<string>();
  for (let attempt = 0; attempt <= 4; attempt++) {
    input.signal?.throwIfAborted();
    const { publication: checks, publicationReviewKey, hash, required, missingChecks, actual: currentCount } =
      publicationChecks(input.chapter, input.length, draft.content, input.previousChapter);
    const publication = baseline ? { ...checks, baseline } : checks;
    const complete = (review: AuditResult) => !review.unavailable && review.reviewedContentHash === hash
      && missingChecks(review).length === 0
      && !review.observations.some(item => item.assessment === "unavailable");
    let audit = attempt === 0 && input.resumedReview && complete(input.resumedReview)
      && input.resumedReview.publicationReviewKey === publicationReviewKey
      ? input.resumedReview : await input.review(draft.content, publication, prior, draft.title);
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
    // A missing or ambiguous quote must never authorize a wider dialogue edit.
    const pinned = Boolean(input.approvedOpening) && draft.content.startsWith(input.approvedOpening!);
    const lockedOpening = pinned ? input.approvedOpening : undefined;
    const replies = audit.observations.filter(item => item.assessment === "issue" && item.code === DIALOGUE_REPLY
      && routeChapterReviewFinding(item) === "local");
    const unfocused = new Set(replies.filter(item => (item.targetHash && item.targetHash !== hash)
      || !editorialRepairRanges(draft.content, [item], input.chapter, lockedOpening)));
    if (unfocused.size) {
      audit = { ...audit, observations: audit.observations.map(item =>
        unfocused.has(item) ? { ...item, assessment: "observation" } : item) };
    }
    const issues = audit.observations.filter(item => item.assessment === "issue");
    const hardFailure = chapterLengthDelivery(currentCount, input.length)?.status === "needs_revision";
    const gateIssues = issues.filter(item => !isLockedOpeningProseAdvice(item, draft.content, input.chapter, lockedOpening));
    const { blockingIssues, rank } = publicationIssueRank(gateIssues, required, hardFailure);
    const blockingCount = blockingIssues.length + (hardFailure ? 1 : 0);
    const blocking = blockingCount > 0;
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

    // Pin the answer, leaving the question and surrounding exchanges as context.
    const localOnly = !blocking && issues.every(item => routeChapterReviewFinding(item) === "local");
    const allGateLocal = gateIssues.every(item => routeChapterReviewFinding(item) === "local");
    const dialogueCleanup = localOnly && issues.some(item => item.code === DIALOGUE_REPLY);
    const readerCleanup = localOnly && issues.some(item => item.code === "prose-readability-reader");
    const blockingProseCleanup = blocking && allGateLocal && gateIssues.some(item => isPublicationBlockingProse(item.code));
    // After three revisions only a single, fully cited local pass may run.
    // Never fall back to a wider passage or model-selected lines on this pass.
    const marked = gateIssues.some(item => item.sourceRefs?.some(ref => ref.purpose));
    const currentTargets = gateIssues.every(item => !item.targetHash || item.targetHash === hash);
    const finalLocalRanges = attempt === 3 && !hardFailure && allGateLocal && currentTargets
      ? editorialRepairRanges(draft.content, gateIssues, input.chapter, lockedOpening) : undefined;
    let targetLines = finalLocalRanges ?? (marked || dialogueCleanup
      ? currentTargets ? editorialRepairRanges(draft.content, gateIssues, input.chapter, lockedOpening) : undefined
      : pinned ? revisionRanges(draft.content, gateIssues, input.chapter, input.length, input.approvedOpening)
      : (readerCleanup || blockingProseCleanup)
        ? selectProseCleanupTargets(draft.content, input.chapter, { ...audit, observations: gateIssues }).targetLines
        : undefined);
    const targetText = pinned && !marked && !dialogueCleanup && !targetLines ? revisionPassage(draft.content, gateIssues, input.chapter, input.length, input.approvedOpening) : undefined;
    const detail = gateIssues.map(item => item.summary).join("\n") || issues.map(item => item.summary).join("\n")
      || `Explicit length bounds were missed (${currentCount}).`;
    let repairIssues = marked || finalLocalRanges || blockingProseCleanup ? gateIssues : issues;
    if (attempt > 0 && !finalLocalRanges) {
      // Minor wording concerns remain advisory. Unclear action, voice drift and
      // missing dialogue punctuation stay blockers and cannot be saved as-is.
      if (!blocking) return { draft, audit, writerCount, usage };
      const fewerBlockers = previousBlockingCount !== undefined && blockingCount < previousBlockingCount;
      const improved = fewerBlockers || (previousRank !== undefined && rank < previousRank);
      // A check such as chapter-canon can clear one conflict and cite another
      // under the same code. A reworded verdict alone is not a new repair target.
      const canRetarget = !hardFailure && !attemptedDrafts.has(hash) && (fewerBlockers || blockingIssues.some(item =>
        hasChangedChapterEvidence(item, prior ?? [], draft.content, input.chapter, hash)));
      if (attempt >= 2 || (!improved && !canRetarget)) {
        // The third repair is limited to verified blocking passages.
        const ranges = attempt === 2 && canRetarget && !pinned && currentTargets
          ? focusedBlockingRanges(draft.content, blockingIssues, input.chapter, input.length) : undefined;
        if (!ranges) throw Object.assign(new Error(detail), { code: "CHAPTER_QUALITY_REJECTED", pauseProduction: true });
        targetLines = ranges;
        repairIssues = blockingIssues;
      }
    }
    if ((marked || pinned || dialogueCleanup) && !targetText && !targetLines) {
      if (localOnly) {
        return { draft, writerCount, usage, audit: { ...audit, observations: audit.observations.map(item =>
          issues.includes(item) ? { ...item, assessment: "observation" as const } : item) } };
      }
      throw Object.assign(new Error(detail), { code: "CHAPTER_QUALITY_REJECTED", pauseProduction: true });
    }
    if (localOnly) {
      beforeLocalCleanup = { draft, audit };
    }
    prior = finalLocalRanges ? gateIssues : issues;
    baseline = chapterReviewBaseline(draft.content, input.chapter, audit);
    attemptedDrafts.add(hash);
    previousRank = rank;
    previousBlockingCount = blockingCount;
    let revised = await input.revise(draft, marked ? repairIssues.map(chapterEditFinding) : repairIssues, targetText, targetLines);
    usage = input.addUsage(usage, revised.tokenUsage);
    // If the selector exhausted its attempts, retry only verifiable blocking citations.
    // Keep the same scope limit and send the changed draft back through review.
    if (revised.unavailable && !pinned && !targetLines && blockingIssues.length && !hardFailure
      && (revised.unavailableCause as { code?: string } | undefined)?.code === "CHAPTER_EDIT_SCOPE_TOO_WIDE") {
      const ranges = focusedBlockingRanges(draft.content, blockingIssues, input.chapter, input.length);
      if (ranges) {
        revised = await input.revise(draft, blockingIssues, undefined, ranges);
        usage = input.addUsage(usage, revised.tokenUsage);
      }
    }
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

function hasChangedChapterEvidence(issue: Observation, prior: readonly Observation[], content: string, chapter: number, hash: string) {
  if ((issue.targetHash && issue.targetHash !== hash) || !citedRanges(content, [issue], chapter)) return false;
  const source = `chapter-${chapter}`;
  const quotes = (item: Observation) => chapterEditRefs(item)
    .filter(ref => ref.sourceId === source || ref.sourceId === source + "-opening")
    .map(ref => ref.quote);
  const previous = prior.filter(item => item.code === issue.code).flatMap(quotes);
  return quotes(issue).some(quote => !previous.includes(quote))
    || previous.some(quote => !content.includes(quote));
}

function focusedBlockingRanges(content: string, issues: readonly Observation[], chapter: number, length: LengthSpec) {
  return boundedRanges(content, revisionRanges(content, issues, chapter, length));
}

function boundedRanges(content: string, ranges?: readonly TextEditRange[]) {
  if (!ranges) return undefined;
  const lines = content.split("\n");
  const filled = (line: string) => line.trim().length > 0;
  const selected = ranges.reduce((sum, range) =>
    sum + lines.slice(range.startLine - 1, range.endLine).filter(filled).length, 0);
  return selected > 0 && selected <= lines.filter(filled).length * FOCUSED_REPAIR_SHARE ? ranges : undefined;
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
function citedRanges(content: string, issues: readonly Observation[], chapter: number): TextEditRange[] | undefined {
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
    const refs = chapterEditRefs(issue).filter(ref => ref.sourceId === source || ref.sourceId === source + "-opening");
    // A finding with nothing to bind cannot be repaired in place.
    if (!refs.length) return undefined;
    for (const ref of issue.code === CHAPTER_TIMELINE ? refs.slice(0, 1) : refs) {
      const range = locate(ref);
      if (!range) return undefined;
      cited.push(range);
    }
  }
  if (!cited.length) return undefined;
  const merged: TextEditRange[] = [];
  for (const range of [...cited].sort((a, b) => a.startLine - b.startLine)) {
    const previous = merged.at(-1);
    if (previous && range.startLine <= previous.endLine) previous.endLine = Math.max(previous.endLine, range.endLine);
    else merged.push({ ...range });
  }
  return merged;
}

/** After the whole-chapter edit, never expand a citation to the tail or guess
 * which occurrence of a repeated passage the reviewer intended. */
export function editorialRepairRanges(content: string, issues: readonly Observation[], chapter: number, approvedOpening?: string) {
  const ranges = citedRanges(content, issues, chapter);
  if (!ranges) return undefined;
  const locked = approvedOpening ? approvedOpening.split(/\r?\n/u).length : 0;
  const editable = locked > 0 ? ranges.filter(range => range.startLine > locked) : ranges;
  return boundedRanges(content, editable.length ? editable : undefined);
}

function revisionRanges(content: string, issues: readonly Observation[], chapter: number, length: LengthSpec, approvedOpening?: string): readonly TextEditRange[] | undefined {
  const merged = citedRanges(content, issues, chapter);
  if (!merged) return undefined;
  // A length miss needs room the cited passages may not have. Keep the wider
  // passage for it rather than failing on an impossible replacement budget.
  const { minimum, maximum } = autonomousChapterRange(length);
  const currentLength = countChapterLength(content, length.countingMode);
  if (currentLength < minimum || currentLength > maximum) return undefined;

  if (!issues.some(item => item.sourceRefs?.some(ref => ref.purpose))
    && issues.some(item => item.code === CHAPTER_OUTCOME || item.code === STORY_STRUCTURE)) {
    // An outcome or structure finding is about how the chapter lands, so the tail stays editable.
    const last = merged.at(-1)!;
    last.endLine = content.split(/\r?\n/u).length;
  }
  const protectedEnd = protectedOpeningEndLine(content, issues, chapter, length, approvedOpening);
  if (protectedEnd > 0) {
    const kept: TextEditRange[] = [];
    for (const range of merged) {
      const startLine = Math.max(range.startLine, protectedEnd + 1);
      if (startLine <= range.endLine) kept.push({ ...range, startLine });
    }
    return kept.length ? kept : undefined;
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
    const refs = chapterEditRefs(item);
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
  if (issues.some(item => item.code === CHAPTER_OUTCOME || item.code === STORY_STRUCTURE)) end = content.length;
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
