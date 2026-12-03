import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { ChapterMeta } from "../models/chapter.js";

export interface ChapterDeleteDeps {
  bookDir(bookId: string): string;
  loadChapterIndex(bookId: string): Promise<ReadonlyArray<ChapterMeta>>;
  rollbackToChapter(bookId: string, targetChapter: number): Promise<ReadonlyArray<number>>;
}

export interface DeleteLatestChapterOptions {
  /** Must equal the latest chapter number; defaults to it. Middle chapters are not deletable. */
  readonly chapterNumber?: number;
}

export interface DeleteLatestChapterResult {
  readonly bookId: string;
  readonly deletedChapter: number;
  readonly title: string;
  readonly rolledBackTo: number;
  readonly discarded: ReadonlyArray<number>;
}

/**
 * Permanently delete the latest chapter and its chapter-specific artifacts,
 * then restore the index and story state from the previous chapter snapshot.
 *
 * Only the latest chapter is deletable — removing a middle chapter would
 * require renumbering every later chapter and replaying state on top of it.
 */
export async function deleteLatestChapter(
  deps: ChapterDeleteDeps,
  bookId: string,
  options: DeleteLatestChapterOptions = {},
): Promise<DeleteLatestChapterResult> {
  const index = await deps.loadChapterIndex(bookId);
  if (index.length === 0) {
    throw new Error(`Book "${bookId}" has no chapters to delete.`);
  }

  const latest = index.reduce((max, chapter) => Math.max(max, chapter.number), 0);
  const requested = options.chapterNumber ?? latest;
  if (requested !== latest) {
    throw new Error(
      `Only the latest chapter (${latest}) can be deleted, but chapter ${requested} was requested. `
      + "Deleting a middle chapter would require renumbering later chapters and replaying state.",
    );
  }

  const bookDir = deps.bookDir(bookId);
  const rollbackTarget = latest - 1;

  // Verify the rollback snapshot is usable BEFORE touching any file, so a
  // failed restore cannot leave the book half-deleted.
  for (const required of ["current_state.md", "pending_hooks.md"]) {
    const snapshotFile = join(bookDir, "story", "snapshots", String(rollbackTarget), required);
    try {
      await stat(snapshotFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new Error(
        `Cannot delete chapter ${latest}: the state snapshot for chapter ${rollbackTarget} is missing `
        + `(story/snapshots/${rollbackTarget}/${required}). Nothing was changed.`,
      );
    }
  }

  const discarded = await deps.rollbackToChapter(bookId, rollbackTarget);
  const entry = index.find((chapter) => chapter.number === latest);

  return {
    bookId,
    deletedChapter: latest,
    title: entry?.title ?? `第${latest}章`,
    rolledBackTo: rollbackTarget,
    discarded,
  };
}
