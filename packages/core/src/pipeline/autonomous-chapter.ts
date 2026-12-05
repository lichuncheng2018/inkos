import { CHAPTER_CANON, CHAPTER_CAUSALITY, CHAPTER_LENGTH_FIT, CHAPTER_OUTCOME, CHAPTER_TIMELINE, OPENING_QUALITY, type AuditResult, type PublicationReview } from "../agents/continuity.js";
import type { ChapterDraft, TokenUsage } from "../agents/writer.js";
import type { LengthSpec } from "../models/length-governance.js";
import type { Observation } from "../models/observation.js";
import { countChapterLength, chapterLengthDelivery } from "../utils/length-metrics.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { isCausalityDetail } from "./chapter-review.js";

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
  revise: (draft: ChapterDraft, issues: readonly Observation[], targetText: string) => Promise<{ revisedContent: string; tokenUsage?: TokenUsage }>;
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
  for (let attempt = 0; attempt <= 1; attempt++) {
    input.signal?.throwIfAborted();
    const hash = chapterReviewContentHash(draft.content, input.chapter);
    const currentCount = count(draft.content);
    const publication = { previousChapter: input.previousChapter,
      ...(currentCount > maximum ? { excess: { actual: currentCount, maximum } } : {}) };
    // Reuse a published-quality review only under the same review method and inputs.
    const publicationReviewKey = JSON.stringify([
      4,
      publication.previousChapter ? chapterReviewContentHash(publication.previousChapter, input.chapter - 1) : null,
      publication.excess ?? null,
    ]);
    const required = [CHAPTER_CANON, CHAPTER_CAUSALITY, CHAPTER_OUTCOME, ...(input.chapter === 1 ? [OPENING_QUALITY] : []),
      ...(publication.previousChapter ? [CHAPTER_TIMELINE] : []), ...(publication.excess ? [CHAPTER_LENGTH_FIT] : [])];
    const missingChecks = (review: AuditResult) => required.filter(code => !review.observations.some(item =>
      item.code === code && (item.assessment === "resolved" || item.assessment === "issue") && item.targetHash === hash));
    const complete = (review: AuditResult) => !review.unavailable && review.reviewedContentHash === hash
      && missingChecks(review).length === 0
      && (!review.observations.some(item => item.code === CHAPTER_CAUSALITY && item.assessment === "issue")
        || review.observations.some(item => isCausalityDetail(item) && item.assessment === "issue"))
      && !review.observations.some(item => item.assessment === "unavailable");
    const audit = attempt === 0 && input.resumedReview && complete(input.resumedReview)
      && input.resumedReview.publicationReviewKey === publicationReviewKey
      ? input.resumedReview : await input.review(draft.content, publication, prior);
    usage = input.addUsage(usage, audit.tokenUsage);
    const unavailable = !complete(audit);
    if (unavailable) {
      const reason = audit.observations.find(item => item.assessment === "unavailable" || item.code === "review-unavailable")?.summary
        ?? (audit.reviewedContentHash !== hash ? "The review does not match the current prose." : "Unverified publication checks: " + missingChecks(audit).join(", "));
      throw Object.assign(new Error(reason), {
        code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE", pauseProduction: true,
      });
    }
    // The causality disposition summarizes the check. Its detail findings
    // provide the specific instructions and the only passages to revise.
    const issues = audit.observations.filter(item => item.assessment === "issue" && item.code !== CHAPTER_CAUSALITY);
    const hardFailure = chapterLengthDelivery(currentCount, input.length)?.status === "needs_revision";
    const rank = issues.reduce((total, item) => total + (isCausalityDetail(item)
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

    const targetText = issues.length ? revisionPassage(draft.content, issues, input.chapter, input.length, input.approvedOpening) : undefined;
    if (attempt === 1 || !targetText) {
      const detail = issues.map(item => item.summary).join("\n") || `Explicit length bounds were missed (${currentCount}).`;
      throw Object.assign(new Error(detail), { code: "CHAPTER_QUALITY_REJECTED", pauseProduction: true });
    }
    prior = issues;
    const revised = await input.revise(draft, issues, targetText);
    usage = input.addUsage(usage, revised.tokenUsage);
    draft = { ...draft, content: revised.revisedContent };
    endingReason = undefined;
  }
  throw new Error("Chapter review attempts exhausted.");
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
