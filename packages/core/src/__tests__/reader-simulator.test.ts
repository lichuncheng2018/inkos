import { expect, it, vi } from "vitest";
import { ReaderSimulatorAgent } from "../agents/reader-simulator.js";
import type { AgentContext } from "../agents/base.js";
import { createLLMClient } from "../llm/provider.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";

vi.mock("../utils/proxy-fetch.js", () => ({ fetchWithProxy: vi.fn() }));

it.each([
  ["en", "current situation, what they want, their motivation", "give exact inclusive line numbers", "wording or rules only when", "do not demand a climax in every chapter", "promises a concrete result", "Preserve effective setup", "observations as []"],
  ["zh", "视角人物眼下的处境、想要什么、行动动机", "给出当前章节的准确起止行号", "只有用词或规则确实难懂", "不用每章强制高潮", "首章若承诺一个具体结果", "保留有效铺垫", "observations 设为 []"],
] as const)("keeps reader simulation focused on comprehension, evidence and the scene's intended effect (%s)", async (language, comprehensionCheck, evidenceCheck, readabilityCheck, climaxCheck, promiseCheck, preservationCheck, emptyIssuesCheck) => {
  const agent = new ReaderSimulatorAgent({
    projectRoot: "/tmp",
    model: "fixture",
    bookId: "story",
    client: { defaults: { maxTokens: 4096 } },
  } as unknown as AgentContext);
  const submit = vi.spyOn(agent as unknown as { submitSourcedReview: (...args: any[]) => Promise<any> }, "submitSourcedReview").mockResolvedValue({
    result: {
      summary: "The scene reads clearly.",
      observations: [{
        code: "weak-payoff",
        category: "quality",
        assessment: "issue",
        summary: "The promise of a hidden signature does not pay off in this scene.",
        evidence: [],
        sourceRefs: [{ sourceId: "chapter-1", quote: "She folded the receipt without reading it." }],
      }],
    },
    usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
  });

  const result = await agent.simulateChapter({
    storyTitle: "The Receipt",
    genre: "Mystery",
    platform: "Fiction app",
    chapterNumber: 1,
    chapterTitle: "The Signature",
    chapterContent: "She folded the receipt without reading it.\nThe clerk waited.",
    previousChapterSummary: "",
    language,
  });

  expect(result.observations[0]).toMatchObject({ code: "reader-weak-payoff", assessment: "issue" });
  const [messages, sources, tool, options] = submit.mock.calls[0]!;
  expect(sources.get("chapter-1")).toBe("She folded the receipt without reading it.\nThe clerk waited.");
  expect(tool.name).toBe("submit_reader_simulation");
  expect(options).toMatchObject({ professionalGuidance: false, includeAuthorRequest: false });
  expect(messages).toHaveLength(2);
  expect(messages[0]!.content).toContain(comprehensionCheck);
  expect(messages[0]!.content).toContain(language === "zh" ? "别把惊喜的反问当成无知" : "ignorance of a familiar fact");
  expect(messages[0]!.content).toContain(evidenceCheck);
  expect(messages[0]!.content).toContain(readabilityCheck);
  expect(messages[0]!.content).toContain(language === "zh" ? "能从动作或对白看明白，就算交代清楚" : "If what people do or say makes the point clear, it is clear enough");
  expect(messages[0]!.content).toContain(climaxCheck);
  expect(messages[0]!.content).toContain(promiseCheck);
  expect(messages[0]!.content).toContain(language === "zh" ? "引用设下期待和最接近兑现却停下来的原文" : "cite the lines that set up that expectation");
  expect(messages[0]!.content).toContain(preservationCheck);
  expect(messages[0]!.content).toContain(emptyIssuesCheck);
  expect(messages[0]!.content).toContain('"sourceRefs":[{"sourceId":"chapter-1","startLine":1,"endLine":1}]');
  const userInput = JSON.parse(messages[1]!.content);
  expect(userInput.story).toEqual({ title: "The Receipt", genre: "Mystery", platform: "Fiction app" });
  expect(userInput).not.toHaveProperty("outline");
  expect(userInput).not.toHaveProperty("authorRequest");
});

it("retries an unusable observation receipt, then reads back a cited finding", async () => {
  const model = "fixture";
  const client = createLLMClient({
    service: "custom", provider: "openai", configSource: "studio", model, apiKey: "fixture",
    baseUrl: "https://example.test/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0,
  });
  const agent = new ReaderSimulatorAgent({ client, model, projectRoot: "/tmp" });
  const chapterContent = "她把收据折起来。\n店员还在等。";
  const fetch = vi.mocked(fetchWithProxy);
  fetch.mockImplementation(async (_url, init) => {
    const request=JSON.parse(String(init?.body));
    const names:string[]=(request.tools??[]).map((tool:{function:{name:string}})=>tool.function.name);
    const attempt=fetch.mock.calls.length;
    let name:string;
    let args:unknown;
    if(attempt===1){
      name="record_review_observation";
      args={code:"unclear-choice",assessment:"issue",summary:"读者不明白她为什么收起收据。"};
    }else if(attempt===2){
      name="record_review_observation";
      args={code:"unclear-choice",assessment:"issue",summary:"读者不明白她为什么收起收据。",
        sourceRefs:[{sourceId:"chapter-2",startLine:1,endLine:1}]};
    }else{
      name=names.find(item=>item==="submit_reader_simulation")??names[0]!;
      args={summary:"人物的选择交代得太快。",observationCodes:["unclear-choice"]};
    }
    return Response.json({choices:[{finish_reason:"tool_calls",message:{tool_calls:[{
      id:`reader-${attempt}`,type:"function",function:{name,arguments:JSON.stringify(args)},
    }]}}]});
  });

  const result = await agent.simulateChapter({
    storyTitle: "收据", chapterNumber: 2, chapterTitle: "签名", chapterContent, language: "zh",
  });

  expect(fetch).toHaveBeenCalledTimes(3);
  const retry = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
  const feedback = retry.messages.find((message: { role: string }) => message.role === "tool");
  expect(JSON.parse(feedback.content)).toMatchObject({ code: "WORKER_SCHEMA_INVALID", issues: [
    { path: "/sourceRefs", message: "Expected required property" },
    { path: "/sourceRefs", message: "Expected array" },
  ] });
  const readback=JSON.parse(String(fetch.mock.calls[2]?.[1]?.body));
  expect(readback.messages.some((message:{role:string;content:string})=>message.role==="tool"&&message.content.includes('source_resolved'))).toBe(true);
  expect(result.observations).toEqual([{
    code:"reader-unclear-choice",assessment:"issue",category:"quality",summary:"读者不明白她为什么收起收据。",
    evidence:[],sourceRefs:[{sourceId:"chapter-2",quote:"她把收据折起来。"}],
  }]);
});

const sonnetTemperatureError = "claude-sonnet-5-5 does not support non-default temperature";

it.each([
  { scenario: "rejected by Claude", apiFormat: "anthropic", errors: [sonnetTemperatureError], attempts: 2, succeeds: true },
  { scenario: "rejected by a non-streaming model", apiFormat: "chat", errors: ["Unsupported parameter: 'temperature' is not supported with this model."], attempts: 2, succeeds: true },
  { scenario: "supported", apiFormat: "anthropic", errors: [], attempts: 1, succeeds: true },
  { scenario: "unrelated error", apiFormat: "chat", errors: ["max_tokens is too large"], attempts: 1, succeeds: false },
  { scenario: "rejected again after omission", apiFormat: "anthropic", errors: [sonnetTemperatureError, sonnetTemperatureError], attempts: 2, succeeds: false },
] as const)("sends temperature only when accepted ($scenario)", async ({ apiFormat, errors, attempts, succeeds }) => {
  const model = apiFormat === "anthropic" ? "claude-sonnet-test" : "fixture";
  const client = createLLMClient({
    service: "custom", provider: "openai", configSource: "studio", model, apiKey: "fixture",
    baseUrl: "https://example.test", apiFormat, stream: apiFormat === "anthropic", thinkingBudget: 0, temperature: 0.7,
    extra: { temperature: 0.7 },
  });
  const submission = { summary: "The scene reads clearly.", observationCodes: [] };
  const fetch = vi.mocked(fetchWithProxy).mockReset();
  fetch.mockImplementation(async () => {
    const error = errors[fetch.mock.calls.length - 1];
    if (error) return Response.json({ type: "error", error: { type: "invalid_request_error", message: error } }, { status: 400 });
    if (apiFormat === "chat") {
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
        id: "reader-1", type: "function", function: { name: "submit_reader_simulation", arguments: JSON.stringify(submission) },
      }] } }] });
    }
    const events = [
      { type: "message_start", message: { id: "reader-1", type: "message", role: "assistant", content: [], model, usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "submit_reader_simulation", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(submission) } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const agent = new ReaderSimulatorAgent({ client, model, projectRoot: "/tmp" });
    const result = agent.simulateChapter({
      storyTitle: "The Receipt", chapterNumber: 1, chapterTitle: "The Signature",
      chapterContent: "She folded the receipt.", language: "en",
    });
    if (succeeds) await expect(result).resolves.toMatchObject({summary:submission.summary,observations:[]});
    else await expect(result).rejects.toThrow(/400/);

    expect(fetch).toHaveBeenCalledTimes(attempts);
    const [first, retry] = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    const { temperature, ...rest } = first;
    expect(temperature).toBe(0.35);
    if (attempts === 2) expect(retry).toEqual(rest);
  } finally {
    vi.unstubAllGlobals();
  }
});
