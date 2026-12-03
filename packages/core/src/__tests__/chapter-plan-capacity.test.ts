import { expect, it, vi } from "vitest";
import { ChapterPlanReviewerAgent } from "../agents/chapter-plan-reviewer.js";
import type { AgentContext } from "../agents/base.js";
import { buildPlannerUserMessage } from "../agents/planner-prompts.js";

it("returns structured capacity guidance with plan scope and hard bounds", async () => {
  const agent = new ChapterPlanReviewerAgent({
    projectRoot: "/tmp",
    model: "fixture",
    client: { defaults: { maxTokens: 4096 } },
  } as unknown as AgentContext);
  const submit = vi.spyOn(agent as unknown as { submitStructured: (...args: any[]) => Promise<any> }, "submitStructured").mockResolvedValue({
    result: {
      premiseOpeningLine: null,
      openingLine: 3,
      capacity: { status: "revise", reason: "关键结果需要展开，例行步骤可以压缩。", suggestedTarget: 1200 },
      observations: [],
    },
    usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 },
  });

  const result = await agent.reviewPlan({
    book: { title: "山门", genre: "仙侠", platform: "other", language: "zh" },
    memo: {
      chapter: 2,
      goal: "守住山门并看清来者身份。",
      body: "## Scenes\n### Play out | 山门 | 沈砚\n- 沈砚挡住来者一剑。\n- 沈砚看清来者腰牌。\n\n## Notes\n- 守门职责不变。",
      threadRefs: [],
    },
    previousEnding: "山门外传来脚步声。",
    lengthSpec: { target: 1000, countingMode: "zh_chars", minChapterLength: 800, maxChapterLength: 1500 },
    protectedBoundaries: "宗门规则不得改动。",
  });

  expect(result).toEqual({ feedback: "", capacity: { status: "revise", reason: "关键结果需要展开，例行步骤可以压缩。", suggestedTarget: 1200 } });
  const [messages, tool] = submit.mock.calls[0]!;
  expect(tool.parameters.properties.capacity).toBeDefined();
  expect(messages[0].content).toContain("区分必需结果");
  expect(messages[0].content).toContain("最迟期限只是结果不得晚于的时间");
  const input = JSON.parse(messages[1].content);
  expect(input.lengthBudget).toEqual({ target: 1000, unit: "字", hardMinimum: 800, hardMaximum: 1500 });
  expect(input.scopeNotes).toContain("守门职责不变。");
  expect(input.protectedBoundaries).toContain("宗门规则不得改动。");
});

it("keeps replanning guidance editorial and separate from author direction", () => {
  const message = buildPlannerUserMessage({
    chapterNumber: 4,
    contextPackage: { selectedContext: [] } as any,
    lengthBudget: { target: 1000, unit: "字" },
    currentInstruction: "保留本章指定的会面。",
    replanningFeedback: "缩短例行准备，在边界内调整目标。",
  });

  expect(message).toContain("## 当前用户指令\n保留本章指定的会面。");
  expect(message).toContain("## 编辑容量意见");
  expect(message).toContain("这是编辑反馈，不是作者指令。");
  expect(message).toContain("缩短例行准备，在边界内调整目标。");
});
