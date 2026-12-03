import type { AuditResult } from "../agents/continuity.js";
import type { ChapterMeta } from "../models/chapter.js";
import type { LengthTelemetry, LengthSpec } from "../models/length-governance.js";
import type { OpeningReview } from "./opening-review.js";
import { openingReviewForContent } from "../utils/opening-review-history.js";

export interface ChapterPersistenceUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export async function persistChapterArtifacts(params: {
  readonly chapterNumber: number;
  readonly chapterTitle: string;
  readonly auditResult: AuditResult;
  readonly openingReview?: OpeningReview;
  readonly chapterContent?: string;
  readonly language?: "zh" | "en";
  readonly finalWordCount: number;
  readonly lengthTelemetry?: LengthTelemetry;
  readonly lengthSpec?: LengthSpec;
  readonly tokenUsage?: ChapterPersistenceUsage;
  readonly pendingStateProjection?: ChapterMeta["pendingStateProjection"];
  readonly productionSources?: ChapterMeta["productionSources"];
  readonly loadChapterIndex: () => Promise<ReadonlyArray<ChapterMeta>>;
  readonly saveChapter: (index: ReadonlyArray<ChapterMeta>) => Promise<void>;
  readonly markBookActiveIfNeeded: () => Promise<void>;
  readonly now?: () => string;
}): Promise<{ readonly entry: ChapterMeta }> {
  const existingIndex = await params.loadChapterIndex();
  const now = params.now?.() ?? new Date().toISOString();
  const previous = existingIndex.find((chapter) => chapter.number === params.chapterNumber);
  const openingReviewState = params.chapterContent !== undefined
    ? openingReviewForContent(previous ?? {}, params.chapterContent, params.language ?? "zh", params.openingReview)
    : {
        openingReview: params.openingReview ?? previous?.openingReview,
        openingReviewHistory: previous?.openingReviewHistory,
      };
  const entry: ChapterMeta = {
    number: params.chapterNumber,
    title: params.chapterTitle,
    wordCount: params.finalWordCount,
    createdAt: now,
    updatedAt: now,
    observations: [...params.auditResult.observations],
    ...(params.productionSources ? { productionSources: params.productionSources } : {}),
    ...(params.auditResult.reviewedContentHash ? { reviewedContentHash: params.auditResult.reviewedContentHash } : {}),
    ...openingReviewState,
    provenance: "generated",
    pendingStateProjection: params.pendingStateProjection,
    lengthTelemetry: params.lengthTelemetry,
    lengthSpec: params.lengthSpec,
    tokenUsage: params.tokenUsage,
  };
  const existingIdx = existingIndex.findIndex((e) => e.number === params.chapterNumber);
  const updatedIndex = existingIdx >= 0
    ? existingIndex.map((e, i) => i === existingIdx ? { ...entry, createdAt: e.createdAt } : e)
    : [...existingIndex, entry];
  await params.saveChapter(updatedIndex);
  await params.markBookActiveIfNeeded();

  return { entry };
}
