export type ChapterProductionStage = "prepare" | "draft" | "review" | "cleanup" | "reader" | "final-check" | "save";

export type ChapterProductionStageStatus = "running" | "completed" | "unavailable" | "unchanged" | "reverted";

export interface ChapterProductionProgress {
  readonly startChapterNumber: number;
  readonly requestedCount: number;
  readonly completedCount: number;
  readonly chapters: ReadonlyArray<{
    readonly chapterNumber: number;
    readonly stages: Readonly<Partial<Record<ChapterProductionStage, ChapterProductionStageStatus>>>;
  }>;
}

export function chapterProductionFromDetails(details: unknown): ChapterProductionProgress | undefined {
  if (!details || typeof details !== "object" || !("chapterProduction" in details)) return;
  const progress = details.chapterProduction as ChapterProductionProgress | undefined;
  return Array.isArray(progress?.chapters) ? progress : undefined;
}
