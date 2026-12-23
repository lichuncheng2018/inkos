import { tmpdir } from "node:os";
import { Type } from "@sinclair/typebox";
import { afterEach, expect, it, vi } from "vitest";
import { runWorkerAgentTool } from "../agent/worker-agent.js";
import { CHARACTER_REACTION, CHAPTER_CANON, CHAPTER_DECISION, CHAPTER_MOMENTUM, CHAPTER_OUTCOME, changedChapterLines, ContinuityAuditor, OPENING_QUALITY, type PublicationReview } from "../agents/continuity.js";
import { createLLMClient } from "../llm/provider.js";
import { ObservationSchema } from "../models/observation.js";
import { editorialRepairRanges } from "../pipeline/autonomous-chapter.js";

afterEach(() => vi.unstubAllGlobals());

function responsesFixture(acceptTools: boolean, openingAttempts: unknown[][] = []) {
  const model = "fixture";
  const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model,
    apiKey: "fixture", baseUrl: "https://example.test/v1", apiFormat: "responses", stream: true, thinkingBudget: 0 });
  const requests: Array<{ tool_choice?: string; tools: { name: string }[]; input: unknown[] }> = [];
  const codes = [CHAPTER_CANON, CHAPTER_DECISION, CHARACTER_REACTION, CHAPTER_OUTCOME, "story-structure", CHAPTER_MOMENTUM, OPENING_QUALITY];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = await new Request(input, init).json() as (typeof requests)[number];
    requests.push(body);
    const call = (name: string, args: unknown, id: string) => ({
      type: "function_call", id: "fc_" + id, call_id: "call_" + id, name, arguments: JSON.stringify(args),
    });
    const finding = (code: string) => {
      const refs = code === OPENING_QUALITY ? openingAttempts.shift() : undefined;
      return call("record_review_observation", {
        code, assessment: refs ? "issue" : "resolved", summary: refs ? "两次交接时间矛盾。" : "有正文依据",
        sourceRefs: refs ?? [{ sourceId: "chapter-1", startLine: 1, endLine: 1 }],
      }, code + requests.length);
    };
    const items = acceptTools && requests.length >= 3 && openingAttempts.length
      ? [finding(OPENING_QUALITY)]
      : acceptTools && requests.length >= 3
      ? [call("submit_chapter_review", { summary: "已核对", observationCodes: codes }, "final")]
      : acceptTools && body.tool_choice === "required"
        ? codes.map(finding)
        : [{ type: "message", id: "msg_1", content: [{ type: "output_text", text: "已审读，未提交。" }] }];
    const events: unknown[] = [];
    for (const item of items) {
      events.push({ type: "response.output_item.added", item: "arguments" in item ? { ...item, arguments: "" } : item });
      if ("arguments" in item) events.push({ type: "response.function_call_arguments.delta", delta: item.arguments });
      events.push({ type: "response.output_item.done", item });
    }
    events.push({ type: "response.completed", response: { status: "completed" } });
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const auditor = new ContinuityAuditor({ client, model, projectRoot: tmpdir() });
  const review = (publication?: PublicationReview, content = "他接通了电话。") => auditor.auditChapter("", content, 1, undefined, {
    language: "zh", autonomous: true, publication, contextPackage: { chapter: 1, selectedContext: [] },
  });
  return { client, model, review, requests, codes };
}

it("gives the reviewer prior passes and changes without treating shifted untouched lines as edits", async () => {
  const { review, requests } = responsesFixture(true);
  const passed = [{ code: OPENING_QUALITY, summary: "开篇选择可信。" }];
  await review({ baseline: { content: "他接通了电话。\n明天就付。\n她挂了电话。\n窗外黑了。", passed } },
    "他接通了电话。\n我问清楚再回你。\n好。\n她挂了电话。\n天已经黑了。");
  const wire = JSON.stringify(requests[0]!.input);
  expect(wire).toContain("开篇选择可信。");
  expect(wire).toContain("changedLines");
  expect(wire).toContain("[2,3,5]");
});

it("requires a distinct contradiction to reopen unchanged prose and keeps broad context out of the edit", async () => {
  const ref = (startLine: number, endLine: number, purpose: string) => ({ sourceId: "chapter-1", startLine, endLine, purpose });
  const target = ref(1, 1, "repair");
  const context = ref(1, 5, "context");
  const { review, requests } = responsesFixture(true, [
    [context], [target, context], [target, ref(1, 1, "conflict")], [target, ref(3, 3, "repair")],
    [target, context, ref(5, 5, "conflict")],
  ]);
  const content = "她说周三交班。\n\n她刚进门。\n\n交班簿上写的是周四。";
  const audit = await review({ baseline: { content: content.replace("刚进门", "在屋里"),
    passed: [{ code: OPENING_QUALITY, summary: "交班安排明确。" }] } }, content);
  expect(JSON.stringify(requests[2]!.input)).toContain("CHAPTER_REPAIR_TARGET_REQUIRED");
  for (const request of requests.slice(3, 6)) {
    const lastResult = request.input.filter(item => (item as { type?: string }).type === "function_call_output").at(-1);
    expect(JSON.stringify(lastResult)).toContain("CHAPTER_RECHECK_CONFLICT_REQUIRED");
  }
  const issue = ObservationSchema.parse(audit.observations.find(item => item.code === OPENING_QUALITY));
  expect(issue.assessment).toBe("issue");
  expect(issue.sourceRefs?.map(ref => ref.purpose)).toEqual(["repair", "context", "conflict"]);
  expect(editorialRepairRanges(content, [issue], 1)).toEqual([{ startLine: 1, endLine: 1 }]);
});

it("lets changed prose reopen a passed check and binds repeated wording to the selected line", async () => {
  const { review, requests } = responsesFixture(true, [[{ sourceId: "chapter-1", startLine: 3, endLine: 3, purpose: "repair" }]]);
  const content = "今天交班。\n\n今天交班。";
  const audit = await review({ baseline: { content: "今天交班。\n\n明天交班。",
    passed: [{ code: OPENING_QUALITY, summary: "已通过。" }] } }, content);
  expect(requests).toHaveLength(3);
  const issue = audit.observations.find(item => item.code === OPENING_QUALITY)!;
  expect(editorialRepairRanges(content, [issue], 1)).toEqual([{ startLine: 3, endLine: 3 }]);
});

it("still rejects prose after a single required chapter review retry", async () => {
  const { review, requests } = responsesFixture(false);
  await expect(review()).rejects.toMatchObject({ code: "MODEL_REQUIRED_TOOL_MISSING" });
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, "required"]);
});

it("requires a tool only on the missing-call retry, then reads back and submits the cited findings", async () => {
  const { review, requests, codes } = responsesFixture(true);
  const result = await review();
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, "required", undefined]);
  expect(requests[1]!.tools).toEqual(requests[0]!.tools);
  expect(requests[1]!.input.slice(0, -1)).toEqual(requests[0]!.input);
  expect(result.observations.map(finding => finding.code)).toEqual(codes);
  expect(result.observations[0]?.sourceRefs).toEqual([{ sourceId: "chapter-1", quote: "他接通了电话。" }]);
});

it("supplies polish comparison separately and makes the protagonist decision check mandatory", async () => {
  const { review, requests } = responsesFixture(true);
  const original = "他想起父亲教过的辨风诀，便收了剑，改走山脊。";
  const checked = await review({ polishComparison: original });
  expect(checked.observations.find(item => item.code === CHARACTER_REACTION)?.reviewQuestion).toContain("本来就懂");
  const wire = JSON.stringify(requests[0]!.input);
  expect(wire).toContain(CHAPTER_DECISION);
  expect(wire).toContain("职业常识");
  expect(wire).toContain("配角和对手");
  expect(checked.observations.find(item => item.code === CHAPTER_DECISION)?.reviewQuestion).toContain("事后最优解");
  expect(wire).toContain(CHARACTER_REACTION);
  expect(wire).toContain("本来就懂");
  expect(wire).toContain("反问");
  expect(wire).toContain("情绪标签");
  expect(wire).toContain("polishComparison");
  expect(wire).toContain(original);
  expect(wire).toContain("绝不是当前正文证据");
});

it("exports the changed line matcher for review consumers", () => {
  expect(changedChapterLines("甲\n重复\n乙\n重复", "甲\n新句\n重复\n乙\n重复")).toEqual([2]);
});

it("keeps other Responses workers on automatic tool selection during feedback", async () => {
  const { client, model, requests } = responsesFixture(false);
  await expect(runWorkerAgentTool(client, model, [{ role: "user", content: "核对日序" }], {
    name: "submit_chapter_timeline", label: "日序", description: "提交日序", parameters: Type.Object({}),
  })).rejects.toMatchObject({ code: "MODEL_REQUIRED_TOOL_MISSING" });
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, undefined]);
});
