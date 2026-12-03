import { describe, expect, it } from "vitest";
import type { ChapterMeta } from "../models/chapter.js";
import { chapterRevisionIssues, preserveUnselectedChapterRevisionIssues } from "../pipeline/chapter-revision-selection.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";

describe("chapter revision selection", () => {
  it("offers only current actionable issues and marks evidence without a unique prose target as unavailable", () => {
    const content = "# 第1章 门外\n\n门缓缓打开。\n脚步声停在门外。";
    const currentHash = chapterReviewContentHash(content, 1);
    const chapter = {
      number: 1,
      title: "门外",
      observations: [
        { code: "current", assessment: "issue", summary: "Clarify the opening.", evidence: ["门缓缓打开。"], targetHash: currentHash },
        { code: "no-quote", assessment: "issue", summary: "Unlocatable finding.", evidence: ["a description not present in the chapter"], targetHash: currentHash },
        { code: "old", assessment: "issue", summary: "Old review.", evidence: ["门缓缓打开。"], targetHash: "sha256:old" },
        { code: "resolved", assessment: "resolved", summary: "Already fixed.", evidence: ["门缓缓打开。"], targetHash: currentHash },
        { code: "execution", assessment: "issue", category: "execution", summary: "Runtime note.", evidence: ["门缓缓打开。"], targetHash: currentHash },
      ],
    } as ChapterMeta;

    const result = chapterRevisionIssues(content, 1, chapter, "zh");
    expect(result.reviewedContentHash).toBe(currentHash);
    expect(result.issues.map(({ code, executable }) => [code, executable])).toEqual([
      ["current", true],
      ["no-quote", false],
    ]);
    expect(result.issues[0]?.targetLines).toEqual([{ startLine: 1, endLine: 1 }]);
    expect(result.issues[1]?.reason).toBeTruthy();
  });

  it("keeps an untouched unselected issue visible under the revised chapter hash", () => {
    const content = "# 第1章 门外\n\n门开了。\n脚步停下。";
    const revisedContent = "# 第1章 门外\n\n门被推开了。\n脚步停下。";
    const oldHash = chapterReviewContentHash(content, 1);
    const meta = {
      number: 1,
      title: "门外",
      observations: [
        { code: "issue-a", assessment: "issue", summary: "Clarify how it opens.", evidence: ["门开了。"], targetHash: oldHash },
        { code: "issue-b", assessment: "issue", summary: "Resolve the approaching footsteps.", evidence: ["脚步停下。"], targetHash: oldHash },
      ],
    } as ChapterMeta;
    const issues = chapterRevisionIssues(content, 1, meta, "zh").issues;
    const selected = issues.find(({ code }) => code === "issue-a")!;
    const carried = preserveUnselectedChapterRevisionIssues({
      content,
      revisedContent,
      chapterNumber: 1,
      chapterTitle: "门外",
      language: "zh",
      issues,
      selectedIssueIds: new Set([selected.id]),
      editedLines: selected.targetLines,
      postReview: [],
    });

    expect(carried.map(({ code }) => code)).toEqual(["issue-b"]);
    expect(carried[0]?.targetHash).toBe(chapterReviewContentHash(revisedContent, 1));
    expect(chapterRevisionIssues(revisedContent, 1, { ...meta, observations: carried }, "zh").issues.map(({ code }) => code)).toEqual(["issue-b"]);
    expect(preserveUnselectedChapterRevisionIssues({
      content,
      revisedContent,
      chapterNumber: 1,
      chapterTitle: "门外",
      language: "zh",
      issues,
      selectedIssueIds: new Set([selected.id]),
      editedLines: selected.targetLines,
      postReview: [{ code: "issue-b", assessment: "issue", summary: "A different finding with the same code.", evidence: ["其他证据。"] }],
    }).map(({ code }) => code)).toEqual(["issue-b"]);
    expect(preserveUnselectedChapterRevisionIssues({
      content,
      revisedContent,
      chapterNumber: 1,
      chapterTitle: "门外",
      language: "zh",
      issues,
      selectedIssueIds: new Set([selected.id]),
      editedLines: selected.targetLines,
      postReview: [{ code: "issue-b", assessment: "resolved", summary: "Already resolved.", evidence: ["脚步停下。"] }],
    })).toEqual([]);

    expect(preserveUnselectedChapterRevisionIssues({
      content,
      revisedContent,
      chapterNumber: 1,
      chapterTitle: "门外",
      language: "zh",
      issues,
      selectedIssueIds: new Set([selected.id]),
      editedLines: [{ startLine: 1, endLine: 2 }],
      postReview: [],
    })).toEqual([]);
  });
});
