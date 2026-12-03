import { describe, expect, it } from "vitest";
import { openingReviewForContent } from "../utils/opening-review-history.js";
import { chapterOpeningHash } from "../utils/chapter-opening.js";

const review = (content: string) => ({
  contentHash: chapterOpeningHash(content, "zh"),
  summary: "The opening review is tied to the visible edition.",
  verdict: "pass" as const,
});

describe("opening review version binding", () => {
  it("moves a stale opening review into history when the first 500 characters change", () => {
    const original = "a".repeat(500);
    const edited = `b${original.slice(1)}`;
    const saved = openingReviewForContent({ openingReview: review(original), openingReviewHistory: [] }, edited);

    expect(saved.openingReview).toBeUndefined();
    expect(saved.openingReviewHistory).toEqual([review(original)]);
  });

  it("keeps the review when only prose after the visible opening changes", () => {
    const opening = "a".repeat(500);
    const saved = openingReviewForContent({ openingReview: review(opening), openingReviewHistory: [] }, `${opening}b`);

    expect(saved.openingReview?.contentHash).toBe(chapterOpeningHash(opening, "zh"));
    expect(saved.openingReviewHistory).toBeUndefined();
  });
});
