import { describe, expect, it } from "vitest";
import { openingReviewForContent } from "../utils/opening-review-history.js";
import { chapterOpeningHash } from "../utils/chapter-opening.js";

const review = (content: string) => ({
  contentHash: chapterOpeningHash(content, "zh"),
  summary: "The first-chapter review is tied to the reviewed edition.",
  verdict: "pass" as const,
});

describe("opening review version binding", () => {
  it("moves a stale first-chapter review into history when the chapter changes", () => {
    const original = "a".repeat(500);
    const edited = `b${original.slice(1)}`;
    const saved = openingReviewForContent({ openingReview: review(original), openingReviewHistory: [] }, edited);

    expect(saved.openingReview).toBeUndefined();
    expect(saved.openingReviewHistory).toEqual([review(original)]);
  });

  it("moves the review into history when prose after the first 500 characters changes", () => {
    const original = "a".repeat(500);
    const saved = openingReviewForContent({ openingReview: review(original), openingReviewHistory: [] }, `${original}b`);

    expect(saved.openingReview).toBeUndefined();
    expect(saved.openingReviewHistory).toEqual([review(original)]);
  });

  it("keeps the review when the chapter text is unchanged", () => {
    const original = "a".repeat(500);
    const saved = openingReviewForContent({ openingReview: review(original), openingReviewHistory: [] }, original);

    expect(saved.openingReview?.contentHash).toBe(chapterOpeningHash(original, "zh"));
    expect(saved.openingReviewHistory).toBeUndefined();
  });
});
