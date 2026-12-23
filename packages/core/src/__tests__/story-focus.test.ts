import { expect, it } from "vitest";
import { dialoguePassages, foundationFocus } from "../agents/story-focus.js";
import { longformPromptContract } from "../agents/longform-prompt-contract.js";
import { getPlannerMemoSystemPrompt } from "../agents/planner-prompts.js";
import { buildWriterSystemPrompt } from "../agents/writer-prompts.js";
import { publicationChecks, publicationIssueRank } from "../pipeline/autonomous-chapter.js";
import { buildLengthSpec } from "../utils/length-metrics.js";

it("checks the premise before prose and preserves credible mistakes in repair", () => {
  expect(foundationFocus(false)).toContain("同行为什么没这么做");
  expect(foundationFocus(false)).toContain("供需");
  expect(longformPromptContract("plan-reviewer")).toContain("即使符合章纲");
  expect(longformPromptContract("reviser")).toContain("保留有依据的误判");
  expect(longformPromptContract("reviewer", "en")).not.toMatch(/[一-龥]/u);
});

it("points to the exchange in numbered prose without turning dialogue into a defect", () => {
  const text = "他放下碗。\n\n“进去了？”\n\n他问：“谁？”\n“老王。”\n“那我也去。”\n雨停了。\n“走吧。”";
  expect(dialoguePassages(text)).toEqual([{ startLine: 3, endLine: 7, turns: 4 }]);
  const { required, hash, missingChecks } = publicationChecks(2, buildLengthSpec(2000), text);
  const observations = required.map(code => ({code, targetHash: hash, summary: "见正文", assessment: "resolved" as const, evidence: []}));
  expect(missingChecks({ summary: "", observations: observations.filter(x => x.code !== "story-structure") })).toEqual(["story-structure"]);
  expect(missingChecks({ summary: "", observations })).toEqual([]);
  const issue = { code: "story-structure", assessment: "issue" as const, evidence: [], summary: "主角为何放弃原计划在两次回忆间丢失" };
  expect(publicationIssueRank([issue], required).blockingIssues).toEqual([issue]);
});

it("preserves the defining choice in both planning modes and in the writer handoff", () => {
  for (const autonomous of [true, false]) {
    expect(getPlannerMemoSystemPrompt("zh", autonomous)).toContain("并行成果");
    expect(getPlannerMemoSystemPrompt("zh", autonomous)).toContain("拿更直接的办法比一比");
    expect(getPlannerMemoSystemPrompt("en", autonomous)).toContain("one readable present");
    const prompt = buildWriterSystemPrompt({language:"zh", chapterWordCount:2000, autonomousLongform:autonomous} as never, null, "", "");
    expect(prompt).toContain("先删不改变认知");
    expect(prompt).toContain("配角和对手也有自己的算盘");
    expect(prompt).toContain("日常小事可以到此为止");
    expect(prompt).not.toContain("李自在");
  }
});
