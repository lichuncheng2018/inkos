import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseAgent } from "../agents/base.js";
import { PlannerAgent, reconciliationContext } from "../agents/planner.js";
import { createLLMClient } from "../llm/provider.js";
import type { ContextPackage } from "../models/input-governance.js";

const baseClient = createLLMClient({
  service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture",
  baseUrl: "http://127.0.0.1:9/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0,
});
const withOutputLimit = (maxTokens: number) => ({ ...baseClient, defaults: { ...baseClient.defaults, maxTokens } });

const entry = (source: string, excerpt: string): ContextPackage["selectedContext"][number] => ({
  source, excerpt, reason: "Selection metadata the reconciliation does not need.", protection: "protected",
});
const context: ContextPackage = { chapter: 4, selectedContext: [
  entry("runtime/chapter_memo", "goal=交付九枚丹"),
  entry("story/author_intent.md", "第5章：同炉丹药，我的凭什么贵一倍"),
  entry("story/book_rules.md", "上下文里的规则副本"),
  entry("story/outline/story_frame.md#document", "上下文里的框架副本"),
  entry("story/pending_hooks.md#H1", "promise | open | 丹峰再找他"),
  entry("runtime/referenced_hook#H1", "H1 在第3章埋下"),
  entry("story/snapshots/3/production_plan.json", "上一阶段确认的计划"),
  entry("story/current_focus.md", "  "),
] };
const content = "林清芷逐枚看过，付清六块。\n他把三枚收进木柜。";

function reconcile(maxTokens: number, prose = content, endLine = 1) {
  const calls: Array<{ messages: Array<{ role: string; content: string }>; options: Record<string, unknown> }> = [];
  vi.spyOn(BaseAgent.prototype as never, "submitStructured" as never).mockImplementation((async (
    messages: Array<{ role: string; content: string }>,
    tool: { validate: (value: unknown) => unknown },
    options: Record<string, unknown>,
  ) => {
    calls.push({ messages, options });
    const result = tool.validate({
      completed: [{ event: "九枚合格成丹，拿到六块", startLine: 1, endLine }],
      dramaticTurn: { pressure: "", choice: "", consequence: "手艺能换灵石", nextQuestion: "" },
      nextChapter: "同炉丹药卖出高价", remainingStage: "在家开炉，接更多代炼",
    });
    return { result, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
  }) as never);
  const run = new PlannerAgent({ client: withOutputLimit(maxTokens), model: "fixture", projectRoot: "." }).reconcileProductionPlan({
    chapterNumber: 4, content: prose, memo: { chapter: 4, goal: "交付九枚丹", body: "场次一", threadRefs: ["H1"] },
    context, storyFrame: "权威故事框架", bookRules: "权威规则",
    pendingHooks: [{ hookId: "H1", status: "open", type: "promise", expectedPayoff: "丹峰再找他" } as never],
  });
  return { run, calls };
}

describe("production plan reconciliation", () => {
  afterEach(() => vi.restoreAllMocks());

  it("identifies the exact completed event and range when its prose exceeds the citation budget", async () => {
    const { run } = reconcile(8192, "丹".repeat(300) + "\n\n" + "药".repeat(301), 3);
    await expect(run).rejects.toThrow(/completed\[0\].*1-3.*601.*600/);
  });

  it("still rejects citations beyond the numbered chapter", async () => {
    await expect(reconcile(8192, content, 3).run).rejects.toMatchObject({ code: "REVIEW_SOURCE_RANGE_INVALID" });
  });

  it("keeps the exact 35-line excerpt when 581 characters plus line breaks occupy 615 positions", async () => {
    const prose = [...Array(17).fill("丹".repeat(32)), "药".repeat(37)].join("\n\n");
    expect(prose).toHaveLength(615);
    const { run } = reconcile(8192, prose, 35);
    expect((await run).plan.completed[0]?.quote).toBe(prose);
  });

  it("leaves room for reasoning and recovers a truncated submission with a larger budget", async () => {
    const { run, calls } = reconcile(64_000);
    const { plan } = await run;
    expect(calls[0]!.options).toMatchObject({ professionalGuidance: false, maxTokens: 16_384, recoverOutputLimit: true });
    expect(plan.completed[0]).toMatchObject({ event: "九枚合格成丹，拿到六块", quote: "林清芷逐枚看过，付清六块。" });
  });

  it("stays within a smaller configured model output limit", async () => {
    const { run, calls } = reconcile(8192);
    await run;
    expect(calls[0]!.options).toMatchObject({ maxTokens: 8192, recoverOutputLimit: true });
  });

  it("sends each input once, without selection metadata", async () => {
    const { run, calls } = reconcile(64_000);
    await run;
    const payload = JSON.parse(calls[0]!.messages.find(message => message.role === "user")!.content);
    expect(payload.context).toEqual([
      { source: "story/author_intent.md", excerpt: "第5章：同炉丹药，我的凭什么贵一倍" },
      { source: "runtime/referenced_hook#H1", excerpt: "H1 在第3章埋下" },
      { source: "story/snapshots/3/production_plan.json", excerpt: "上一阶段确认的计划" },
    ]);
    expect(payload).toMatchObject({ bookRules: "权威规则", storyFrame: "权威故事框架", memo: { goal: "交付九枚丹" } });
    expect(payload.pendingHooks.map((hook: { hookId: string }) => hook.hookId)).toEqual(["H1"]);
    expect(JSON.stringify(payload)).not.toContain("Selection metadata");
  });

  it("keeps unrelated sources whose names only resemble supplied inputs", () => {
    expect(reconciliationContext({ chapter: 1, selectedContext: [
      entry("story/book_rules.md.bak", "备份"), entry("runtime/chapter_memo_history", "历史"),
    ] }).map(item => item.source)).toEqual(["story/book_rules.md.bak", "runtime/chapter_memo_history"]);
  });
});
