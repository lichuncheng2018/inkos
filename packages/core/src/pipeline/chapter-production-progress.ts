export type ChapterProductionStage = "prepare" | "replan" | "draft" | "draft-revision" | "review" | "cleanup" | "reader" | "final-check" | "opening-check" | "save";

export type ChapterProductionStageStatus = "running" | "completed" | "unavailable" | "unchanged" | "reverted" | "skipped";

export type ChapterQualityStatus = "checks_passed" | "needs_attention" | "unavailable";

export interface ChapterProductionProgress {
  readonly startChapterNumber: number;
  readonly requestedCount: number;
  readonly completedCount: number;
  readonly chapters: ReadonlyArray<{
    readonly chapterNumber: number;
    readonly stages: Readonly<Partial<Record<ChapterProductionStage, ChapterProductionStageStatus>>>;
    readonly completion?: {
      readonly qualityStatus: ChapterQualityStatus;
      readonly stateProjection: "pending" | "applied";
    };
  }>;
}

export function chapterProductionFromDetails(details: unknown): ChapterProductionProgress | undefined {
  if (!details || typeof details !== "object" || !("chapterProduction" in details)) return;
  const progress = details.chapterProduction as ChapterProductionProgress | undefined;
  return Array.isArray(progress?.chapters) ? progress : undefined;
}
