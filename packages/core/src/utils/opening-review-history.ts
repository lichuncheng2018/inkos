import type { ChapterMeta } from "../models/chapter.js";
import type { OpeningReview } from "../pipeline/opening-review.js";
import { chapterOpeningHash } from "./chapter-opening.js";

/** Keep old blind reviews as versioned evidence, but expose one only for matching opening text. */
export function openingReviewForContent(
  chapter: Pick<ChapterMeta, "openingReview" | "openingReviewHistory">,
  content: string,
  language: "zh" | "en" = "zh",
  replacement?: OpeningReview,
) {
  const currentHash = chapterOpeningHash(content, language);
  const previous = chapter.openingReview;
  const history = [...(chapter.openingReviewHistory ?? [])];
  if (previous && previous.contentHash !== currentHash) history.push(previous);
  const openingReview = replacement?.contentHash === currentHash
    ? replacement
    : previous?.contentHash === currentHash ? previous : undefined;
  return {
    openingReview,
    openingReviewHistory: history.length ? history : undefined,
  };
}
