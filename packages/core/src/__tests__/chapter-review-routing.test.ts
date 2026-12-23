import { describe, expect, it } from "vitest";
import { CHAPTER_PLAN_DEVIATION, CHAPTER_STRUCTURE_ISSUE, PROSE_READABILITY, SCENE_STRUCTURE_ISSUE } from "../agents/continuity.js";
import { publicationIssueRank } from "../pipeline/autonomous-chapter.js";
import { isLockedOpeningProseAdvice, isPublicationBlockingProse, routeChapterReviewFinding, selectChapterCleanupTargets, selectStructuralReviewFindings, selectStructuralReviewIssues, selectStructuralReviewTargets } from "../pipeline/chapter-review.js";
import { PROSE_LINT_ISSUE_PREFIX } from "../utils/prose-lint.js";
import type { AuditResult } from "../agents/continuity.js";

describe("chapter review finding routing", () => {
  it("keeps structural, local, canon and subjective findings separate", () => {
    expect(routeChapterReviewFinding({ code: CHAPTER_STRUCTURE_ISSUE, summary: "causal gap", evidence: [], category: "quality", assessment: "issue" })).toBe("structural");
    expect(routeChapterReviewFinding({ code: SCENE_STRUCTURE_ISSUE, summary: "missing turn", evidence: [], category: "quality", assessment: "issue" })).toBe("structural");
    expect(routeChapterReviewFinding({ code: PROSE_READABILITY, summary: "unclear", evidence: [], category: "quality", assessment: "issue" })).toBe("local");
    expect(routeChapterReviewFinding({ code: CHAPTER_PLAN_DEVIATION, summary: "omission", evidence: [], category: "quality", assessment: "issue" })).toBe("canon");
    expect(routeChapterReviewFinding({ code: "taste", summary: "quiet", evidence: [], category: "quality", assessment: "observation" })).toBe("subjective");
  });

  it("blocks unclear action, voice drift and unpunctuated dialogue, not wording nits", () => {
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-clarity`)).toBe(true);
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-clarity-speaker`)).toBe(true);
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-opening-speaker`)).toBe(true);
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-voice`)).toBe(true);
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-voice-ledger`)).toBe(true);
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-dialogue-ending`)).toBe(true);
    expect(isPublicationBlockingProse(`${PROSE_LINT_ISSUE_PREFIX}dialogue-ending`)).toBe(true);
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-character-reaction`)).toBe(true);
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-payoff`)).toBe(false);
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-dialogue-reply`)).toBe(false);
    expect(isPublicationBlockingProse(`${PROSE_READABILITY}-wording`)).toBe(false);
    const unclear = { code: `${PROSE_READABILITY}-clarity`, summary: "谁在说话不清楚", evidence: [], category: "quality" as const, assessment: "issue" as const };
    expect(publicationIssueRank([unclear], []).blockingIssues).toEqual([unclear]);
    expect(publicationIssueRank([unclear], []).rank).toBe(100);
  });

  it.each(["clarity", "character-reaction"])("keeps approved opening %s findings advisory", suffix => {
    const opening = "潮水已经淹到窗沿。";
    const content = `${opening}\n\n后文。`;
    expect(isLockedOpeningProseAdvice({
      code: `${PROSE_READABILITY}-${suffix}`,
      sourceRefs: [{ sourceId: "chapter-1", quote: opening }],
    }, content, 1, opening)).toBe(true);
    expect(isLockedOpeningProseAdvice({
      code: `${PROSE_READABILITY}-${suffix}`,
      sourceRefs: [{ sourceId: "chapter-1", quote: "后文。" }],
    }, content, 1, opening)).toBe(false);
  });

  it("selects only uniquely cited structural issues from the current chapter", () => {
    const content = "她推门进去。\n\n天亮了。\n天亮了。";
    const review: AuditResult = { summary: "review", observations: [
      { code: SCENE_STRUCTURE_ISSUE, summary: "missing action", category: "quality", assessment: "issue", evidence: [], sourceRefs: [{ sourceId: "chapter-4", quote: "她推门进去。" }] },
      { code: CHAPTER_STRUCTURE_ISSUE, summary: "duplicate evidence", category: "quality", assessment: "issue", evidence: [], sourceRefs: [{ sourceId: "chapter-4", quote: "天亮了。" }] },
      { code: CHAPTER_STRUCTURE_ISSUE, summary: "plan finding", category: "quality", assessment: "issue", evidence: [], sourceRefs: [{ sourceId: "chapter-4-plan", quote: "天亮了。" }] },
    ] };
    const selected = selectStructuralReviewTargets(content, 4, review);
    expect(selected.findings.map((item) => item.summary)).toEqual(["missing action"]);
    expect(selected.targetLines).toEqual([{ startLine: 1, endLine: 1 }]);
    expect(selectStructuralReviewFindings(content, 4, review).map((item) => item.summary)).toEqual(["missing action"]);
  });

  it("keeps an ambiguously cited structural issue as a blocker without choosing an edit target", () => {
    const content = "The clerk waits.\n\nThe clerk waits.";
    const review: AuditResult = { summary: "Repeated passage.", observations: [{
      code: CHAPTER_STRUCTURE_ISSUE, summary: "The chapter repeats a routine exchange.", category: "quality", assessment: "issue", evidence: [],
      sourceRefs: [{ sourceId: "chapter-4", quote: "The clerk waits." }],
    }] };
    expect(selectStructuralReviewFindings(content, 4, review)).toEqual([]);
    expect(selectStructuralReviewIssues(content, 4, review)).toHaveLength(1);
  });

  it("keeps cleanup targets on prose and structure without a causal repair path", () => {
    const content = "她只验了第一垛。\n\n其余的都好。\n\n好砖一垛垛进了库。";
    const review: AuditResult = { summary: "review", observations: [{
      code: `${PROSE_READABILITY}-restatement`, summary: "复读已经立过的规矩。", category: "quality", assessment: "issue", evidence: [],
      sourceRefs: [{ sourceId: "chapter-4", quote: "其余的都好。" }],
    }] };
    expect(routeChapterReviewFinding(review.observations[0]!)).toBe("local");
    const targets = selectChapterCleanupTargets(content, 4, review);
    expect(targets.restructureScenes).toBe(false);
    expect(targets.findings.map((item) => item.code)).toEqual([`${PROSE_READABILITY}-restatement`]);
    expect(targets.targetLines).toEqual([{ startLine: 3, endLine: 3 }]);
  });
});
