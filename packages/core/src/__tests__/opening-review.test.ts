import { describe, expect, it, vi } from "vitest";
import { runWorkerAgentTool } from "../agent/worker-agent.js";
import type { AgentContext } from "../agents/base.js";
import { reviewChapterOpening } from "../pipeline/opening-review.js";
import { chapterOpeningExcerpt, chapterOpeningHash, openingCharacterCount } from "../utils/chapter-opening.js";

vi.mock("../agent/worker-agent.js", () => ({ runWorkerAgentTool: vi.fn() }));
const runReview = vi.mocked(runWorkerAgentTool);
const context = { model: "mock-reader", client: { defaults: { maxTokens: 8192 } } } as AgentContext;
const dimensions = ["naturalness", "immersion", "voice", "premise", "payoff", "momentum", "prose"];

describe("opening review", () => {
  it("counts visible Unicode characters, punctuation and system panels and excludes the document heading", () => {
    expect(openingCharacterCount("# 第1章 标题\r\n\r\n𠮷，\n\n【好】", "zh")).toBe(5);
    const prose = "甲".repeat(499) + "𠮷";
    const chapter = `# 第1章 标题\n\n${prose}。后文`;
    expect(chapterOpeningExcerpt(chapter, "zh")).toBe(prose);
    expect(chapterOpeningHash(chapter, "zh")).toBe(chapterOpeningHash(prose, "zh"));
    expect(chapterOpeningHash("乙" + prose, "zh")).not.toBe(chapterOpeningHash(prose, "zh"));
  });

  it("sends only the visible opening and derives the verdict from evidence-backed checks", async () => {
    const excerpt = "鞋没人收。" + "甲".repeat(495);
    const chapter = `# 第1章 不得送审的标题\n\n${excerpt}\n\n不能曝光的后文`;
    const finding = { assessment: "adequate", evidence: "鞋没人收。", reason: "鞋留在门外，具体可见。" };
    const checks = Object.fromEntries(dimensions.map((key) => [key, finding]));
    runReview.mockImplementationOnce(async (_client, _model, messages, tool) => {
      expect(messages.map(({ role }) => role)).toEqual(["system", "user"]);
      expect(messages[1]?.content).toBe(excerpt);
      expect(messages.map(({ content }) => content).join("")).not.toContain("不能曝光");
      const summary = "鞋没人来收，情境明确，后文动力偏弱。";
      const facts = { rules: [], realized: [], pending: [] };
      expect(() => tool.validate?.({ facts, summary, checks: { ...checks, voice: { ...finding, evidence: "不能曝光" } } }))
        .toThrow(/Use exact excerpts/);
      return tool.validate?.({ facts, summary, checks: { ...checks, momentum: { ...finding, assessment: "material_issue" } } }) as never;
    });
    const result = await reviewChapterOpening(context, chapter, "zh");
    expect(result.verdict).toBe("revise");
    expect(result.contentHash).toBe(chapterOpeningHash(excerpt, "zh"));
    expect(result.checks.voice.evidence).toBe("鞋没人收。");
  });

  it("grounds selection rules and separates an immediate payoff from a conditional later effect", async () => {
    const rule = "每日从九项中选三。";
    const immediate = "丹田一热，卡了半年的关口倏地松开。炼气二层。";
    const threshold = "第三次解锁常驻敛息，自动维持，不耗法力。";
    const excerpt = `${rule}修为、敛息术、庚金指。${immediate}他主动运起敛息术，妖鼠扑空。敛息术累计一次。${threshold}`;
    const finding = { assessment: "adequate", evidence: rule, reason: "选择规则清楚。" };
    const checks = {
      ...Object.fromEntries(dimensions.map((key) => [key, finding])),
      payoff: { assessment: "strong", evidence: immediate, reason: "选择当场改变处境。" },
      momentum: { assessment: "strong", evidence: threshold, reason: "后续还有明确期待。" },
    };
    const facts = { rules: [rule], realized: [immediate], pending: [threshold] };
    const summary = "破局有实感，后续也有期待。";
    runReview.mockImplementationOnce(async (_client, _model, messages, tool) => {
      expect(messages[0]?.content).toContain("候选数量和实际选取数量");
      expect(messages[0]?.content).toContain("主动施展已会的能力");
      expect(() => tool.validate?.({ facts: { ...facts, rules: ["每日三选一。"] }, checks, summary }))
        .toThrow(/Use exact excerpts.*rules/);
      const pendingAsPayoff = { ...checks, payoff: { ...checks.payoff, evidence: "常驻敛息，自动维持，不耗法力。" } };
      expect(() => tool.validate?.({ facts, checks: pendingAsPayoff, summary }))
        .toThrow(/A strong payoff must cite a realized change/);
      expect(() => tool.validate?.({
        facts: { ...facts, realized: [pendingAsPayoff.payoff.evidence] },
        checks: pendingAsPayoff,
        summary,
      })).toThrow(/Keep pending effects/);
      return tool.validate?.({ facts, checks, summary }) as never;
    });
    const result = await reviewChapterOpening(context, excerpt, "zh");
    expect(result).toMatchObject({ verdict: "pass", checks: { payoff: { evidence: immediate }, momentum: { evidence: threshold } } });
    expect(result).not.toHaveProperty("facts");
  });
});
