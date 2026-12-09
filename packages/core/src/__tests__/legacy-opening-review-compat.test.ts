import { describe, expect, it } from "vitest";
import { ChapterMetaSchema } from "../models/chapter.js";
import { ProjectConfigSchema } from "../models/project.js";

const chapter = {
  number: 1,
  title: "Chapter 1",
  wordCount: 10,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  observations: [],
  provenance: "generated" as const,
};

const finding = { assessment: "adequate" as const, evidence: "证据", reason: "原因" };

const review = {
  contentHash: "sha256:legacy",
  summary: "Legacy blind review.",
  verdict: "revise" as const,
  reading: { assessment: "strong" as const, evidence: "证据", reason: "原因" },
  checks: {
    naturalness: finding,
    immersion: finding,
    voice: finding,
    premise: finding,
    payoff: finding,
    momentum: finding,
    prose: finding,
  },
};

describe("legacy first-chapter review compatibility", () => {
  it("loads a persisted chapter index that still carries openingReview fields", () => {
    const parsed = ChapterMetaSchema.parse({
      ...chapter,
      openingReview: review,
      openingReviewHistory: [review],
    });
    expect(parsed.openingReview?.contentHash).toBe("sha256:legacy");
    expect(parsed.openingReviewHistory).toHaveLength(1);
  });

  it("loads a project config that still carries the removed opening review switches", () => {
    const parsed = ProjectConfigSchema.parse({
      name: "legacy",
      version: "0.1.0",
      llm: { provider: "openai", baseUrl: "http://127.0.0.1:11434/v1", model: "fixture" },
      chapterQuality: { openingReviewEnabled: true, maxOpeningRevisions: 2 },
    });
    expect(parsed.chapterQuality?.openingReviewEnabled).toBe(true);
    expect(parsed.chapterQuality?.maxOpeningRevisions).toBe(2);
  });
});
