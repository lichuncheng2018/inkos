import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginChapterSteps, withChapterSteps } from "../pipeline/chapter-steps.js";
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
    tool: { name: string; validate: (value: unknown) => unknown },
    options: Record<string, unknown>,
  ) => {
    calls.push({ messages, options });
    const result = tool.validate(tool.name === "submit_event_citations" ? {
      ranges: [{ index: 0, startLine: 1, endLine }],
    } : {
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
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("identifies the exact completed event and range when its prose exceeds the citation budget", async () => {
    const { run } = reconcile(8192, "丹".repeat(300) + "\n\n" + "药".repeat(301), 3);
    await expect(run).rejects.toThrow(/completed\[0\].*1-3.*601.*600/);
  });

  it("keeps an exact full-line ending with a unique result without calling a second model", async () => {
    const ending = "九枚合格成丹都已装瓶。\n\n他收了六块灵石。";
    const { run, calls } = reconcile(8192, "风".repeat(590) + "\n\n" + ending, 5);
    expect((await run).plan.completed[0]?.quote).toBe(ending);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["六块", "六块"], ["", "十六块"], ["九枚合格", "六块"],
  ])("asks for clarification if the outcome is ambiguous or loses evidence (%s / %s)", async (prefix, payment) => {
    const ending = prefix === "九枚合格" ? "合格成丹" : "九枚合格成丹";
    const { run, calls } = reconcile(8192, prefix + "风".repeat(600) + "\n" + ending + "\n实收" + payment, 3);
    await expect(run).rejects.toThrow(/maximum 600/);
    expect(calls).toHaveLength(2);
  });

  it("bounds upstream_error retries and reports the failed tool after repeated Responses errors", async () => {
    const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture",
      apiKey: "fixture", baseUrl: "https://example.test/v1", apiFormat: "responses", stream: true, thinkingBudget: 0 });
    const request = vi.fn(async () => new Response(
      'data: {"type":"error","code":"upstream_error","message":"upstream_error"}\n\n',
      { headers: { "Content-Type": "text/event-stream" } }));
    vi.stubGlobal("fetch", request);
    const run = new PlannerAgent({ client, model: "fixture", projectRoot: "." }).reconcileProductionPlan({
      chapterNumber: 4, content, memo: { chapter: 4, goal: "交付", body: "交货", threadRefs: [] },
      context, storyFrame: "框架", bookRules: "规则", pendingHooks: [],
    });
    await expect(run).rejects.toMatchObject({ code: "MODEL_UPSTREAM_ERROR", resultTool: "submit_production_plan" });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each(["correct", "empty", "invalid", "resume"] as const)("repairs only oversized citations after an empty Responses turn (%s)", async outcome => {
    const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture",
      apiKey: "fixture", baseUrl: "https://example.test/v1", apiFormat: "responses", stream: true, thinkingBudget: 0 });
    const plan = {
      completed: [{ event: "交付", startLine: 1, endLine: 1 },
        { event: "收款", startLine: 2, endLine: 5, storyTime: "午后" }],
      dramaticTurn: { pressure: "", choice: "", consequence: "拿到钱", nextQuestion: "" },
      nextChapter: "接新单", remainingStage: "只在原计划中出现",
    };
    const requests: Array<{ tools: { name: string }[]; input: unknown[]; tool_choice?: string }> = [];
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = await new Request(input, init).json() as (typeof requests)[number];
      requests.push(body);
      const n = requests.length;
      const events: unknown[] = [];
      if (n === 1 || (n >= (outcome === "resume" ? 6 : 3) && outcome !== "empty")) {
        const args = n === 1 ? plan : { ranges: [{ index: outcome === "invalid" ? 0 : 1, startLine: 5, endLine: 5 }] };
        const item = { type: "function_call", id: "fc_" + n, call_id: "call_" + n, name: body.tools[0]!.name, arguments: JSON.stringify(args) };
        events.push({ type: "response.output_item.added", item: { ...item, arguments: "" } },
          { type: "response.function_call_arguments.delta", delta: item.arguments }, { type: "response.output_item.done", item });
      }
      events.push({ type: "response.completed", response: { status: "completed" } });
      return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
        { headers: { "Content-Type": "text/event-stream" } });
    });
    const reconcile = () => new PlannerAgent({ client, model: "fixture", projectRoot: "." }).reconcileProductionPlan({
      chapterNumber: 4, content: ["交货。", "丹".repeat(510), "药".repeat(512), "", "他收了六块灵石。"].join("\n"),
      memo: { chapter: 4, goal: "交付", body: "交货", threadRefs: [] }, context, storyFrame: "框架", bookRules: "规则", pendingHooks: [],
    });
    if (outcome === "resume") {
      const root = await mkdtemp(join(tmpdir(), "inkos-steps-"));
      const attempt = () => withChapterSteps(root, "fixture", 4, async () => {
        await beginChapterSteps("same-source", "continue", false);
        return reconcile();
      });
      try {
        await expect(attempt()).rejects.toMatchObject({ code: "MODEL_EMPTY_RESPONSE" });
        expect(requests).toHaveLength(5);
        const recovered = await attempt();
        expect(recovered.plan.completed[1]?.quote).toBe("他收了六块灵石。");
        expect(requests.map(r => r.tools[0]!.name)).toEqual(["submit_production_plan", ...Array(5).fill("submit_event_citations")]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
      return;
    }
    const run = reconcile();
    if (outcome === "empty") {
      await expect(run).rejects.toMatchObject({ code: "MODEL_EMPTY_RESPONSE", resultTool: "submit_event_citations" });
      expect(requests).toHaveLength(3);
    } else if (outcome === "invalid") {
      await expect(run).rejects.toThrow(/listed index/);
    } else {
      const { plan: accepted } = await run;
      expect(accepted).toMatchObject({ ...plan, completed: [
        { event: "交付", quote: "交货。" }, { event: "收款", storyTime: "午后", quote: "他收了六块灵石。" },
      ] });
      expect(requests).toHaveLength(3);
    }
    expect(requests.slice(0, 3).map(r => r.tool_choice)).toEqual([undefined, undefined, "required"]);
    expect(requests[0]!.tools[0]!.name).toBe("submit_production_plan");
    for (const request of requests.slice(1)) {
      expect(request.tools[0]!.name).toBe("submit_event_citations");
      expect(JSON.stringify(request.input)).not.toContain(plan.remainingStage);
    }
    expect(JSON.stringify(requests[2]!.input)).toContain("Execution feedback");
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
