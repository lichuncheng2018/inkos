import { expect, it, vi } from "vitest";
import { ReaderSimulatorAgent, type ReaderMemoryItem } from "../agents/reader-simulator.js";
import { withExecutionEvidence } from "../harness/execution-evidence.js";
import { createLLMClient } from "../llm/provider.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";
import { mergeReaderIssues, readerCheckpoint, readerAdvice } from "../pipeline/serial-reader.js";
import { buildPlannerUserMessage } from "../agents/planner-prompts.js";

vi.mock("../utils/proxy-fetch.js", () => ({ fetchWithProxy: vi.fn() }));

const tokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
const memory: ReaderMemoryItem = { id: "1-0", kind: "expectation", text: "他能否出城", since: 1, updated: 1 };

it("sends only reader-visible information through the model transport and resolves valid lines", async () => {
  const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture",
    apiKey: "fixture", baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0 });
  const agent = new ReaderSimulatorAgent({ client, model: "fixture", projectRoot: "." });
  const args = { summary: "终于出城了。",
    notes: [{ kind: "payoff", startLine: 3, endLine: 3, text: "他出城了", replaces: "1-0" },
      { kind: "fatigue", startLine: 2, endLine: 2, text: "空行", replaces: "" }],
    issues: [{ startLine: 1, endLine: 1, text: "哪里来的马？" }, { startLine: 5, endLine: 6, text: "越界" }] };
  vi.mocked(fetchWithProxy).mockResolvedValueOnce(Response.json({
    choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{
      id: "read", type: "function", function: { name: "submit_serial_reading", arguments: JSON.stringify(args) },
    }] } }],
  }));
  const result = await withExecutionEvidence(() => {}, () => agent.simulateChapter({
    storyTitle: "出城", chapterNumber: 2, chapterTitle: "城门", chapterContent: "他跳上马。\n\n他出了城。",
    previousEnding: "城门大开。", readerMemory: [memory], previousChapterSummary: "私密状态", language: "zh",
  }), undefined, null, "秘密大纲：结局回城");
  expect(fetchWithProxy).toHaveBeenCalledOnce();
  const request = JSON.parse(String(vi.mocked(fetchWithProxy).mock.calls[0]![1]?.body));
  expect(JSON.stringify(request.messages)).not.toMatch(/私密状态|秘密大纲|结局回城/u);
  expect(JSON.stringify(request.messages)).toContain("他能否出城");
  expect(result.notes).toEqual([{ kind: "payoff", text: "他出城了", quote: "他出了城。", replaces: "1-0" }]);
  expect(result.observations).toHaveLength(1);
  expect(result.observations[0]?.sourceRefs?.[0]?.quote).toBe("他跳上马。");
});

it("limits each memory category and fades old impressions earlier than expectations", () => {
  const items: ReaderMemoryItem[] = [memory, { ...memory, id: "1-1", kind: "emotion" },
    ...Array.from({ length: 12 }, (_, i) => ({ ...memory, id: "5-" + i, kind: "knowledge" as const, updated: 5 }))];
  const snapshot = readerCheckpoint({ lineage: "", items }, 6, "城门", "他跳上马。", "zh");
  expect(snapshot.items.filter(item => item.kind === "knowledge")).toHaveLength(6);
  expect(snapshot.items.some(item => item.kind === "emotion")).toBe(false);
  const readerFeedback = readerAdvice(snapshot, 7);
  expect(readerFeedback).toContain('"chaptersElapsed":5');
  const prompt = buildPlannerUserMessage({ chapterNumber: 7, contextPackage: { chapter: 7, selectedContext: [] },
    readerFeedback, lengthBudget: { target: 2000, unit: "字" }, language: "zh" });
  expect(prompt).toContain("他能否出城");
  expect(prompt).toContain("不改大纲");
  expect(readerCheckpoint(snapshot, 41, "题", "文", "zh").items).toEqual([]);
});

it("ignores overlapping, ambiguous, protected and overbroad reader findings", () => {
  const content = "开场\n重复\n重复\n抬头\n出城\n往东\n河堤上的马车掉进了河里。";
  const finding = (quote: string) => ({ code: "reader-local", assessment: "issue" as const, summary: "不明白",
    evidence: [quote], sourceRefs: [{ sourceId: "chapter-1", quote }] });
  const audit = { summary: "已审", observations: [{ ...finding("抬头\n出城"), code: "prose-readability" }] };
  const observations = ["开场", "重复", "出城\n往东", "找不到", content].map(finding);
  expect(mergeReaderIssues(audit, { content, title: "题", result: { summary: "", observations, tokenUsage } }, 1, "开场"))
    .toEqual(audit);
});
