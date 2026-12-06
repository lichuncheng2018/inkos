import { describe, expect, it, vi } from "vitest";
import { runWorkerAgentTool } from "../agent/worker-agent.js";
import type { AgentContext } from "../agents/base.js";
import { reviewChapterOpening } from "../pipeline/opening-review.js";
import { chapterOpeningHash, openingBody } from "../utils/chapter-opening.js";

vi.mock("../agent/worker-agent.js", () => ({ runWorkerAgentTool: vi.fn() }));
const runReview = vi.mocked(runWorkerAgentTool);
const context = { model: "mock-reader", client: { defaults: { maxTokens: 8192 } } } as AgentContext;
const dimensions = ["naturalness", "immersion", "voice", "premise", "payoff", "momentum", "prose"];
const sourceRange = (startLine: number, endLine = startLine) => ({ startLine, endLine });

describe("opening review", () => {
  it("drops the chapter heading and sends the complete first chapter without truncation", () => {
    const body = ["鞋没人收。", "甲".repeat(1200), "后文第一句。", "后文第二句。"].join("\n\n");
    const chapter = `# 第1章 不得送审的标题\r\n\r\n${body}`;
    expect(openingBody(chapter, "zh")).toBe(body);
    expect(openingBody(body, "zh")).toBe(body);
    expect(chapterOpeningHash(chapter, "zh")).toBe(chapterOpeningHash(body, "zh"));
    expect(chapterOpeningHash("乙" + body, "zh")).not.toBe(chapterOpeningHash(body, "zh"));
  });

  it("sends the whole chapter to the blind reader and keeps a merely readable draft below the recommendation threshold", async () => {
    const body = ["鞋没人收。", "甲".repeat(1200), "后文第一句。", "后文第二句。"].join("\n\n");
    const chapter = `# 第1章 不得送审的标题\n\n${body}`;
    const finding = { assessment: "adequate", evidence: sourceRange(1), reason: "鞋留在门外，具体可见。" };
    const checks = Object.fromEntries(dimensions.map((key) => [key, finding]));
    runReview.mockImplementationOnce(async (_client, _model, messages, tool) => {
      expect(messages.map(({ role }) => role)).toEqual(["system", "user", "user"]);
      expect(messages[1]?.content).toBe(body);
      expect(messages[2]?.content).toContain("1\t鞋没人收。");
      expect(messages[2]?.content).toContain("4\t后文第二句。");
      expect(messages.map(({ content }) => content).join("")).not.toContain("不得送审的标题");
      const summary = "鞋没人来收，情境明确，后文动力偏弱。";
      const facts = { rules: [], realized: [], pending: [] };
      const reading = { ...finding, reason: "知道鞋在门外，读到这里随时能停。" };
      expect(() => tool.validate?.({ facts, reading, summary, checks: { ...checks, voice: { ...finding, evidence: sourceRange(20) } } }))
        .toThrow(/REVIEW_SOURCE_RANGE_INVALID/);
      return tool.validate?.({ facts, reading, summary, checks }) as never;
    });
    const result = await reviewChapterOpening(context, chapter, "zh");
    expect(result.verdict).toBe("revise");
    expect(result.contentHash).toBe(chapterOpeningHash(body, "zh"));
    expect(result.checks.voice.evidence).toBe("鞋没人收。");
  });

  it("grounds selection rules and separates an immediate payoff from a conditional later effect", async () => {
    const rule = "每日从九项中选三。";
    const immediate = "丹田一热，卡了半年的关口倏地松开，修为到了炼气二层。";
    const threshold = "第三次解锁常驻敛息，自动维持，不耗法力。";
    const excerpt = [rule, "修为、敛息术、庚金指。", immediate, "他主动运起敛息术，妖鼠扑空。", "敛息术累计一次。", threshold].join("\n");
    const finding = { assessment: "adequate", evidence: sourceRange(1), reason: "选择规则清楚。" };
    const checks = {
      ...Object.fromEntries(dimensions.map((key) => [key, finding])),
      payoff: { assessment: "strong", evidence: sourceRange(3), reason: "选择当场改变处境。" },
      momentum: { assessment: "strong", evidence: sourceRange(6), reason: "后续还有明确期待。" },
    };
    const facts = { rules: [sourceRange(1)], realized: [sourceRange(3)], pending: [sourceRange(6)] };
    const summary = "破局有实感，后续也有期待。";
    const reading = { ...finding, evidence: sourceRange(3), assessment: "strong", reason: "想看一次有用的选择如何改变下次分配。" };
    runReview.mockImplementationOnce(async (_client, _model, messages, tool) => {
      expect(messages[0]?.content).toContain("候选数量和实际选取数量");
      expect(messages[0]?.content).toContain("主动施展已会的能力");
      expect(messages[2]?.content).toContain("1\t每日从九项中选三。");
      expect(() => tool.validate?.({ facts: { ...facts, rules: [sourceRange(99)] }, reading, checks, summary }))
        .toThrow(/REVIEW_SOURCE_RANGE_INVALID/);
      const pendingAsPayoff = { ...checks, payoff: { ...checks.payoff, evidence: sourceRange(6) } };
      expect(() => tool.validate?.({ facts, reading, checks: pendingAsPayoff, summary }))
        .toThrow(/A strong payoff must cite a realized change/);
      expect(() => tool.validate?.({
        facts: { ...facts, realized: [sourceRange(6)] },
        reading,
        checks: pendingAsPayoff,
        summary,
      })).toThrow(/Keep pending effects/);
      return tool.validate?.({ facts, reading, checks, summary }) as never;
    });
    const result = await reviewChapterOpening(context, excerpt, "zh");
    expect(result).toMatchObject({
      verdict: "pass",
      reading: { evidence: immediate },
      checks: { payoff: { evidence: immediate }, momentum: { evidence: threshold } },
    });
    expect(result).not.toHaveProperty("facts");
  });
});
