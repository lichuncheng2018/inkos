import { createHash } from "node:crypto";
import type { ChapterMeta } from "../models/chapter.js";
import type { Observation } from "../models/observation.js";
import { chapterOpeningHash } from "../utils/chapter-opening.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { chapterDocumentBody } from "../utils/chapter-document.js";
import type { TextEditRange } from "../utils/text-range-edits.js";

export interface ChapterRevisionIssue {
  readonly id: string;
  readonly code: string;
  readonly summary: string;
  readonly evidence: readonly string[];
  readonly category?: Observation["category"];
  readonly assessment: Observation["assessment"];
  readonly executable: boolean;
  readonly reason?: string;
  readonly targetLines: readonly TextEditRange[];
  readonly observation: Observation;
}

/** Review items bound to the current chapter version and their source evidence. */
export function chapterRevisionIssues(content: string, chapterNumber: number, chapter: ChapterMeta, language: "zh" | "en"): {
  readonly reviewedContentHash: string;
  readonly issues: readonly ChapterRevisionIssue[];
} {
  const reviewedContentHash = chapterReviewContentHash(content, chapterNumber);
  const body = chapterDocumentBody(content, chapterNumber, chapter.title, language);
  const observations: Observation[] = chapter.observations.filter((item) =>
    item.targetHash === reviewedContentHash
      && item.assessment === "issue"
      && item.category !== "execution"
  );

  if (chapterNumber === 1 && chapter.openingReview
    && chapter.openingReview.contentHash === chapterOpeningHash(content, language)) {
    for (const [check, finding] of Object.entries(chapter.openingReview.checks ?? {})) {
      if (finding.assessment !== "material_issue") continue;
      observations.push({
        code: `chapter-opening-review:${check}`,
        summary: finding.reason,
        evidence: [finding.evidence],
        category: "quality",
        assessment: "issue",
        targetHash: reviewedContentHash,
      });
    }
  }

  return {
    reviewedContentHash,
    issues: [...new Map(observations.map((observation) => {
      const sourceQuotes = (observation.sourceRefs ?? [])
        .filter(({ sourceId }) => sourceId === `chapter-${chapterNumber}`)
        .map(({ quote }) => quote);
      const evidence = [...new Set([
        ...observation.evidence,
        ...sourceQuotes,
      ].filter((value) => value.trim()))];
      const targetLines = [...new Map(evidence.flatMap((quote) => {
        const start = body.indexOf(quote);
        if (!quote.trim() || start < 0 || body.indexOf(quote, start + 1) !== -1) return [];
        const startLine = body.slice(0, start).split("\n").length;
        return [[`${startLine}:${startLine + quote.split("\n").length - 1}`, {
          startLine, endLine: startLine + quote.split("\n").length - 1,
        }] as const];
      }))].map(([, range]) => range);
      const id = revisionIssueId(observation);
      return [id, {
        id,
        code: observation.code,
        summary: observation.summary,
        evidence,
        category: observation.category,
        assessment: observation.assessment,
        executable: targetLines.length > 0,
        ...(!targetLines.length ? { reason: "缺少可唯一定位到当前正文的证据" } : {}),
        targetLines,
        observation,
      }] as const;
    }))].map(([, issue]) => issue),
  };
}

export function revisionIssueId(observation: Observation): string {
  const fingerprint = JSON.stringify({
    code: observation.code,
    summary: observation.summary,
    evidence: observation.evidence,
    category: observation.category,
    assessment: observation.assessment,
    scope: observation.scope,
    targetHash: observation.targetHash,
    sourceRefs: observation.sourceRefs,
  });
  return `sha256:${createHash("sha256").update(fingerprint).digest("hex")}`;
}

export function preserveUnselectedChapterRevisionIssues(params: {
  readonly content: string;
  readonly revisedContent: string;
  readonly chapterNumber: number;
  readonly chapterTitle: string;
  readonly language: "zh" | "en";
  readonly issues: readonly ChapterRevisionIssue[];
  readonly selectedIssueIds: ReadonlySet<string>;
  readonly editedLines: readonly TextEditRange[];
  readonly postReview: readonly Observation[];
}): Observation[] {
  const originalBody = chapterDocumentBody(params.content, params.chapterNumber, params.chapterTitle, params.language);
  const revisedBody = chapterDocumentBody(params.revisedContent, params.chapterNumber, params.chapterTitle, params.language);
  const revisedHash = chapterReviewContentHash(params.revisedContent, params.chapterNumber);
  return params.issues.flatMap((issue) => {
    if (params.selectedIssueIds.has(issue.id) || !issue.executable || issue.targetLines.some((target) =>
      params.editedLines.some((edited) => target.startLine <= edited.endLine && edited.startLine <= target.endLine))) return [];
    const sameFinding = params.postReview.some((finding) => {
      if (finding.code !== issue.code || (finding.assessment !== "issue" && finding.assessment !== "resolved")) return false;
      if (finding.summary.trim() === issue.summary.trim()) return true;
      const oldEvidence = new Set([
        ...issue.evidence,
        ...(issue.observation.sourceRefs ?? []).filter(({ sourceId }) => sourceId === `chapter-${params.chapterNumber}`).map(({ quote }) => quote),
      ]);
      const newEvidence = [
        ...finding.evidence,
        ...(finding.sourceRefs ?? []).filter(({ sourceId }) => sourceId === `chapter-${params.chapterNumber}`).map(({ quote }) => quote),
      ];
      return newEvidence.some((quote) => oldEvidence.has(quote));
    });
    if (sameFinding) return [];
    const quotes = issue.evidence.filter((quote) => {
      const start = originalBody.indexOf(quote);
      return quote.trim() && start >= 0 && originalBody.indexOf(quote, start + 1) === -1;
    });
    if (!quotes.length || quotes.some((quote) => {
      const start = revisedBody.indexOf(quote);
      return start < 0 || revisedBody.indexOf(quote, start + 1) !== -1;
    })) return [];
    return [{ ...issue.observation, targetHash: revisedHash }];
  });
}
