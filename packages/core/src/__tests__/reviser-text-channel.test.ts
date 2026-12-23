import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Model } from "@mariozechner/pi-ai";
import { createLLMClient } from "../llm/provider.js";
import { ReviserAgent } from "../agents/reviser.js";
import { buildLengthSpec } from "../utils/length-metrics.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import type { Observation } from "../models/observation.js";

const fetchWithProxyMock = vi.hoisted(() => vi.fn());

vi.mock("../utils/proxy-fetch.js", () => ({
  fetchWithProxy: fetchWithProxyMock,
}));

const model: Model<"openai-completions"> = {
  id: "test-model",
  name: "test-model",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "https://example.test/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8192,
};

type RequestBody = {
  temperature?: number;
  tools?: unknown[];
  messages: Array<{ role: string; content: string }>;
};

const text = (content: string) => new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
const toolCall = (name: string, args: unknown) => new Response(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
  id: name, type: "function", function: { name, arguments: JSON.stringify(args) },
}] } }] }));

function reviser(projectRoot = "/tmp") {
  const client = createLLMClient({ provider: "openai", service: "custom", configSource: "studio", baseUrl: model.baseUrl, model: model.id, apiKey: "fixture", apiFormat: "chat", stream: false, temperature: 0, thinkingBudget: 0 });
  return new ReviserAgent({ client, model: model.id, projectRoot });
}

/** Queue one response per model request and keep the request bodies. */
function serve(responses: ReadonlyArray<Response>): RequestBody[] {
  const requests: RequestBody[] = [];
  fetchWithProxyMock.mockImplementation(async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return responses[requests.length - 1]!;
  });
  return requests;
}

const userText = (request: RequestBody) => request.messages.filter((message) => message.role === "user").map((message) => message.content).join("\n");
const context = { chapter: 1, selectedContext: [] };

describe("reviser plain-text prose channel", () => {
  beforeEach(() => { fetchWithProxyMock.mockReset(); });

  it("edits the full reviewed chapter in the work's own voice, protecting the opening and rejecting invalid drafts", async () => {
    const opening = "他推开铺门。";
    const original = opening + "\n\n他一进门就把账结了。这说明他已经把钱还清了。";
    const polished = opening + "\n\n他数出三枚铜钱，等掌柜把欠条撕了才走。";
    const requests = serve([text("门早就开了。"), text(opening + "\n\n" + "钱".repeat(100)), text("# 第1章 新标题\n\n" + polished)]);
    const polish = () => reviser().polishChapter({
      language: "zh", chapterNumber: 1, title: "还钱", content: original, approvedOpening: opening,
      lengthSpec: buildLengthSpec(35, "zh", { maxChapterLength: 60 }), chapterMemo: "本章结清赊账。",
      contextPackage: { chapter: 1, selectedContext: [
        { source: "story/author_intent.md", excerpt: "市井口吻，保留小动作。", protection: "protected", reason: "author" },
      ] },
      findings: [{ code: "redundant", assessment: "issue", summary: "结账后又解释一遍。", evidence: [],
        sourceRefs: [{ sourceId: "chapter-1", quote: "这说明他已经把钱还清了。" }] }],
    });
    await expect(polish()).rejects.toMatchObject({ code: "CHAPTER_APPROVED_OPENING_CHANGED" });
    expect(requests).toHaveLength(1);
    const result = await polish();
    expect(requests[2]!.messages.at(-1)!.content).toContain("至少删减46字");
    expect(result.revisedContent).toBe(polished);
    expect(requests).toHaveLength(3);
    const prompt = requests[0]!.messages.map(m => m.content).join("\n");
    for (const phrase of ["网文精修编辑", "付费读者", "删改后对照原稿", "市井口吻，保留小动作。", "本章结清赊账。", "结账后又解释一遍。", original]) {
      expect(prompt).toContain(phrase);
    }
    expect(prompt).not.toContain("张椿承");
    expect(userText(requests[1]!)).not.toContain("门早就开了。");
  });

  const polishInput = {
    language:"zh" as const, chapterNumber:1, title:"三个涨停板", content:"甲".repeat(2240),
    lengthSpec:buildLengthSpec(2000,"zh",{minChapterLength:1800,maxChapterLength:2500}),
    chapterMemo:"收款",contextPackage:context,findings:[],
  };

  it("measures the 2240 to 2737 case, corrects only length and retains the full ending",async()=>{
    const ending = "他收下四千八百元。";
    const corrected = "钱".repeat(2500-ending.length)+"\n\n"+ending;
    const requests = serve([text("# 第1章 三个涨停板\n\n"+"钱".repeat(2737)),text(corrected)]);
    const result = await reviser().polishChapter(polishInput);
    expect(userText(requests[0]!)).toContain("上限只剩260字");
    expect(requests[1]!.messages.at(-1)!.content).toContain("2737字，至少删减237字，建议删减约497字");
    expect(result.revisedContent).toBe(corrected);
    expect(result.wordCount).toBe(2500);
    expect(result.revertedPolishCounts).toBeUndefined();
    expect(requests).toHaveLength(2);
  });

  it("retains an in-range original only after two length misses, never by cutting the ending",async()=>{
    const requests=serve([text("乙".repeat(2737)),text("丙".repeat(2501))]);
    const result=await reviser().polishChapter(polishInput);
    expect(requests).toHaveLength(2);
    expect(result).toMatchObject({revisedContent:polishInput.content,wordCount:2240,revertedPolishCounts:[2737,2501]});
  });

  it("does not fall back to an invalid original or hide a damaged correction",async()=>{
    serve([text("乙".repeat(2510)),text("丙".repeat(1799))]);
    await expect(reviser().polishChapter({...polishInput,content:"甲".repeat(2650)}))
      .rejects.toMatchObject({code:"CHAPTER_LENGTH_OUT_OF_RANGE"});
    serve([text("乙".repeat(2510)),text("\uFFFD"+"丙".repeat(1900))]);
    await expect(reviser().polishChapter(polishInput)).rejects.toMatchObject({code:"CHAPTER_REPAIR_TEXT_DAMAGED"});
  });

  it("protects the approved opening throughout correction",async()=>{
    const opening="这个字不能动。";
    serve([text(opening+"\n\n"+"乙".repeat(2600)),text("丙".repeat(2100))]);
    await expect(reviser().polishChapter({...polishInput,approvedOpening:opening,content:opening+"\n\n"+polishInput.content}))
      .rejects.toMatchObject({code:"CHAPTER_APPROVED_OPENING_CHANGED"});
  });

  it("uses word counts for an English shortfall and treats a target alone as advisory",async()=>{
    const input={...polishInput,language:"en" as const,content:"I came in too soon.",
      lengthSpec:buildLengthSpec(5,"en",{minChapterLength:4,maxChapterLength:6})};
    const requests=serve([text("I came."),text("I came in early.")]);
    expect((await reviser().polishChapter(input)).wordCount).toBe(4);
    expect(requests[1]!.messages.at(-1)!.content).toContain("2 words. Add at least 2");
    const unbounded=serve([text("I came in far too early today.")]);
    expect((await reviser().polishChapter({...input,lengthSpec:buildLengthSpec(5,"en")})).wordCount).toBe(7);
    expect(unbounded).toHaveLength(1);
  });

  it("resolves the previous review against its chapter and retries a formerly empty scope with those findings", async () => {
    const root = await mkdtemp(join(tmpdir(), "inkos-review-reference-"));
    const original = "门外有人敲门。\n\n他把四笔收入逐项复算，又把余额重新算了一遍。\n\n木子一口气念完了整套设备规划。\n\n他起身去开门。\n";
    const authorRequest = "修订审查发现的问题";
    const findings: Observation[] = [
      { code: "repeated-accounting", assessment: "issue", category: "quality", summary: "第二段重复念账，保留金额，减少复算。", evidence: [], targetHash: chapterReviewContentHash(original, 1), sourceRefs: [{ sourceId: "chapter-1", quote: "他把四笔收入逐项复算，又把余额重新算了一遍。" }] },
      { code: "setting-recital", assessment: "observation", category: "quality", summary: "第三段设备规划像念设定，改为自然对白，不添加事件。", evidence: [], targetHash: chapterReviewContentHash(original, 1), sourceRefs: [{ sourceId: "chapter-1", quote: "木子一口气念完了整套设备规划。" }] },
    ];
    const requests: RequestBody[] = [];
    fetchWithProxyMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)); requests.push(request);
      const name = request.tools?.[0]?.function.name;
      if (name === "submit_edit_location") return toolCall(name, { location: { kind: "reference", targets: [{ quote: "审查发现的问题" }] } });
      if (name === "submit_author_target_scopes") {
        const input = JSON.parse(request.messages.findLast((message: {role:string}) => message.role === "user").content);
        return toolCall(name, { target_0: { selections: input.observations?.length ? findings.map((finding, index) => ({ unitId: `p${index + 2}.l1`, text: finding.sourceRefs![0]!.quote })) : [], reason: input.observations?.length ? "仅定位作者要求修订的当前审查意见。" : "未提供审查意见，无法定位。" } });
      }
      return text("【第1处】\n他确认了到账金额，收起手机。\n【第2处】\n木子说\"老板，挣够了再换电脑。\"");
    });
    const options = { language: "zh" as const, chapterTitle: "来客", contextPackage: context, proseChannel: "text" as const,
      authorSource: { workId: "work", artifactId: "chapter-1", revisionId: "accepted", content: original, request: authorRequest } };
    try {
      await expect(reviser(root).reviseChapter(root, original, 1, [], "spot-fix", undefined, options)).rejects.toMatchObject({ code: "ARTIFACT_EDIT_TARGET_NOT_FOUND" });
      const ignored: Observation[] = [
        { ...findings[0]!, code: "old-edition", targetHash: "sha256:old" },
        { ...findings[0]!, code: "already-resolved", assessment: "resolved" },
        { ...findings[0]!, code: "review-unavailable", assessment: "unavailable" },
        { ...findings[0]!, code: "story-state", category: "execution" },
      ];
      const result = await reviser(root).reviseChapter(root, original, 1, [...findings, ...ignored], "spot-fix", undefined, options);
      expect(result.revisedContent).toBe("门外有人敲门。\n\n他确认了到账金额，收起手机。\n\n木子说\"老板，挣够了再换电脑。\"\n\n他起身去开门。\n");
      expect(result.editPermission?.selectedOriginalText).toEqual(findings.map(finding => finding.sourceRefs![0]!.quote));
      const locating = requests.filter(request => (request.tools?.[0] as {function?:{name:string}})?.function?.name === "submit_edit_location");
      expect(locating).toHaveLength(2);
      expect(JSON.parse(userText(locating[1]!))).toMatchObject({ authorRequest, observations: findings });
      const selection = [...requests].reverse().find(request => (request.tools?.[0] as {function?:{name:string}})?.function?.name === "submit_author_target_scopes")!;
      expect(JSON.parse(userText(selection))).toMatchObject({ authorRequest, observations: findings });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("keeps an explicit passage restriction when another review finding points outside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "inkos-review-boundary-"));
    const original = "他复算了一遍收入。\n\n木子念完了设备清单。\n";
    const authorRequest = "只修订第一段的观察问题，第二段保持原样。";
    const findings: Observation[] = [{ code: "setting-recital", assessment: "observation", category: "quality", summary: "第二段像念清单。", evidence: [], targetHash: chapterReviewContentHash(original, 1) }];
    const requests = serve([
      toolCall("submit_edit_location", { location: { kind: "paragraphs", boundary: "first", count: 1 } }),
    ]);
    try {
      await expect(reviser(root).reviseChapter(root, original, 1, findings, "spot-fix", undefined, {
        language: "zh", contextPackage: context, proseChannel: "text", targetText: "木子念完了设备清单。",
        authorSource: { workId: "work", artifactId: "chapter-1", revisionId: "accepted", content: original, request: authorRequest },
      })).rejects.toMatchObject({ code: "ARTIFACT_EDIT_OPERATION_BOUNDARY" });
      expect(requests).toHaveLength(1);
      expect(JSON.parse(userText(requests[0]!))).toMatchObject({ authorRequest, observations: findings });
      expect(requests[0]!.messages.filter(message => message.role === "system").map(message => message.content).join("\n")).toContain("Preserve every explicit author restriction");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("asks for only the replacement budget when a spot fix overflows",async()=>{
    const requests=serve([text("钱".repeat(16)),text("钱已付清。")]);
    const result=await reviser().reviseChapter("/tmp","开头。\n\n原段。\n\n结尾。",1,[],"spot-fix",undefined,{
      language:"zh",contextPackage:context,targetText:"原段。",proseChannel:"text",
      lengthSpec:buildLengthSpec(10,"zh",{maxChapterLength:12}),
    });
    expect(requests[1]!.messages.at(-1)!.content).toContain("合计最多6字");
    expect(result.revisedContent).toBe("开头。\n\n钱已付清。\n\n结尾。");
  });

  it("answers a selected passage as plain text and keeps every byte around it", async () => {
    const selected = "他把三枚铜钱排在桌上，先数一遍，再数一遍，待确认无误，便收入袖中。";
    const original = `掌柜的把秤一撂。\n\n“就这些？”\n\n${selected}\n\n门外有人咳了一声。\n`;
    const requests = serve([text("他把铜钱往桌上一拍。\n“三枚，一个子儿不少。”")]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [{
      code: "ZHUQUE-SUSPECTED-1", assessment: "issue", category: "quality", summary: "这一段被判成疑似机器写作。", evidence: [selected],
    }], "spot-fix", undefined, { language: "zh", contextPackage: context, targetText: selected, proseChannel: "text" });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.tools ?? []).toHaveLength(0);
    expect(requests[0]!.temperature).toBe(0.7);
    const system = requests[0]!.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    expect(system).toContain("先按已激活 Skill 的修订方法找出每一处读着像机器写的具体原因");
    expect(system).toContain("让惊喜或疑虑落在新变化上");
    expect(system).toContain("不放进工具参数");
    expect(system).not.toContain("通过指定结果工具提交");
    const request = userText(requests[0]!);
    expect(request).toContain(`上文（不改）：\n掌柜的把秤一撂。\n“就这些？”`);
    expect(request).toContain(`需修改的原文：\n${selected}`);
    expect(request).toContain("下文（不改）：\n门外有人咳了一声。");
    // The chapter separates paragraphs with a blank line; the reply used single newlines.
    expect(result.revisedContent).toBe("掌柜的把秤一撂。\n\n“就这些？”\n\n他把铜钱往桌上一拍。\n\n“三枚，一个子儿不少。”\n\n门外有人咳了一声。\n");
  });

  it("drops the model's remark about its own task when it is glued to the replacement prose", async () => {
    const selected = "这段要改。";
    const original = `开头。\n\n${selected}\n\n结尾。\n`;
    const requests = serve([text("我会按长篇修订和本书文风处理这一处。先读取并选定整场原文范围。这次修改只动这一段。他把铜钱往桌上一拍。")]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, {
      language: "zh", contextPackage: context, targetText: selected, proseChannel: "text",
    });

    expect(requests).toHaveLength(1);
    expect(result.revisedContent).toBe("开头。\n\n他把铜钱往桌上一拍。\n\n结尾。\n");
  });

  it("binds several marked passages to their ranges and drops surrounding lines handed back", async () => {
    const original = [
      "第一段写得像一份清单，逐条列出规矩。",
      "中间这一段没有人标出来，照原样留着。",
      "第三段把账又念了一遍，一文不差地念。",
      "结尾这一段也照原样留着，不许改动。",
    ].join("\n") + "\n";
    const requests = serve([
      toolCall("submit_chapter_edit_ranges", { ranges: [{ startLine: 3, endLine: 3 }, { startLine: 1, endLine: 1 }] }),
      text("好的，重写如下。\n\n**【第1处】**\n老周把规矩说了个大概。\n中间这一段没有人标出来，照原样留着。\n\n### 【第2处】\n“还剩七文。”他把钱袋系紧。"),
    ]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, { language: "zh", contextPackage: context, proseChannel: "text" });

    expect(requests).toHaveLength(2);
    expect(requests[0]!.tools).toHaveLength(1);
    expect(requests[1]!.tools ?? []).toHaveLength(0);
    const request = userText(requests[1]!);
    expect(request).toContain("## 要重写的地方（共2处）");
    expect(request).toContain("每一处前面单独一行写【第N处】");
    expect(result.revisedContent).toBe([
      "老周把规矩说了个大概。",
      "中间这一段没有人标出来，照原样留着。",
      "“还剩七文。”他把钱袋系紧。",
      "结尾这一段也照原样留着，不许改动。",
    ].join("\n") + "\n");
  });

  it("refuses a model-selected repair that takes over most of the chapter and uses the narrowed selection", async () => {
    const lines = ["甲段照旧。", "乙段照旧。", "丙段要改。", "丁段照旧。", "戊段照旧。", "己段照旧。"];
    const original = lines.join("\n") + "\n";
    const requests = serve([
      toolCall("submit_chapter_edit_ranges", { ranges: [{ startLine: 1, endLine: 6 }] }),
      toolCall("submit_chapter_edit_ranges", { ranges: [{ startLine: 3, endLine: 3 }] }),
      text("丙段改好了。"),
    ]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, {
      language: "zh", contextPackage: context, proseChannel: "text", maxRangeShare: 0.5,
    });

    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[0]!.tools)).toContain("at most 50% of the chapter's non-empty lines");
    expect(JSON.stringify(requests[1]!.messages)).toContain("focused repair, not a rewrite");
    expect(result.revisedContent).toBe(["甲段照旧。", "乙段照旧。", "丙段改好了。", "丁段照旧。", "戊段照旧。", "己段照旧。"].join("\n") + "\n");
  });

  it("lets cleanup omit a fully cited redundant passage and preserves neighboring lines", async () => {
    const redundant = "他这才明白，她已经决定留下来了。";
    const original = ["她把车票撕了。", redundant, "门口的大巴开走了。"].join("\r\n");
    const requests = serve([text("[[OMIT]]")]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, {
      language: "zh", contextPackage: context, proseChannel: "text",
      cleanupQuotes: [redundant],
      revisionPlan: { sharedDecisions: "省掉重复解释。", targetLines: [{ startLine: 2, endLine: 2 }] },
    });
    expect(requests).toHaveLength(1);
    expect(userText(requests[0]!)).not.toContain("和原文相当");
    expect(result.revisedContent).toBe("她把车票撕了。\r\n门口的大巴开走了。");
  });

  it("keeps an uncited fact on the same line when cleanup proposes dropping the whole passage", async () => {
    const original = "She tore the ticket. She clearly meant to stay.\nThe bus left.";
    const requests = serve([text("[[OMIT]]"), text("She tore the ticket.")]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, {
      language: "en", contextPackage: context, proseChannel: "text",
      cleanupQuotes: ["She clearly meant to stay."],
      revisionPlan: { sharedDecisions: "Cut the recap.", targetLines: [{ startLine: 1, endLine: 1 }] },
    });
    expect(requests).toHaveLength(2);
    expect(result.revisedContent).toBe("She tore the ticket.\nThe bus left.");
  });

  it("requires an explicit omission and preserves a nonempty chapter", async () => {
    const original = "门响了，门外有人敲门。";
    const requests = serve([text(" "), text("[[OMIT]]"), text("门外有人敲门。")]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, {
      language: "zh", contextPackage: context, proseChannel: "text",
      cleanupQuotes: [original],
      revisionPlan: { sharedDecisions: "省掉重复解释。", targetLines: [{ startLine: 1, endLine: 1 }] },
    });
    expect(requests).toHaveLength(3);
    expect(result.revisedContent).toBe("门外有人敲门。");
  });

  it("sends an incomplete draft back with the reason and uses the corrected one", async () => {
    const original = "甲段要改。\n乙段不动。\n丙段要改。\n";
    const requests = serve([
      toolCall("submit_chapter_edit_ranges", { ranges: [{ startLine: 1, endLine: 1 }, { startLine: 3, endLine: 3 }] }),
      text("新甲段。"),
      text("【第1处】\n新甲段。\n【第2处】\n新丙段。"),
    ]);
    const candidates: string[] = [];
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, {
      language: "zh", contextPackage: context, proseChannel: "text", onCandidate: async (content) => { candidates.push(content); },
    });

    expect(requests).toHaveLength(3);
    const retry = requests[2]!.messages;
    expect(retry.at(-2)).toMatchObject({ role: "assistant", content: "新甲段。" });
    expect(retry.at(-1)!.content).toContain("这一稿没有采用，原章没有改动");
    // An unmarked reply cannot be assigned to either passage.
    expect(retry.at(-1)!.content).toContain("没有找到第1、2处的替换正文");
    expect(candidates).toEqual(["新甲段。\n乙段不动。\n新丙段。\n"]);
    expect(result.revisedContent).toBe("新甲段。\n乙段不动。\n新丙段。\n");
  });

  it("binds a passage whose replacement starts on the marker's own line", async () => {
    const original = [
      "第一段写得像一份清单，逐条列出规矩。",
      "中间这一段没有人标出来，照原样留着。",
      "第三段把账又念了一遍，一文不差地念。",
      "结尾这一段也照原样留着，不许改动。",
    ].join("\n") + "\n";
    const requests = serve([
      toolCall("submit_chapter_edit_ranges", { ranges: [{ startLine: 3, endLine: 3 }, { startLine: 1, endLine: 1 }] }),
      text("【第1处】老周把规矩说了个大概。\n（第2处）“还剩七文。”他把钱袋系紧。"),
    ]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, { language: "zh", contextPackage: context, proseChannel: "text" });

    expect(requests).toHaveLength(2);
    expect(result.degraded).toBeUndefined();
    expect(result.revisedContent).toBe([
      "老周把规矩说了个大概。",
      "中间这一段没有人标出来，照原样留着。",
      "“还剩七文。”他把钱袋系紧。",
      "结尾这一段也照原样留着，不许改动。",
    ].join("\n") + "\n");
  });

  it("keeps every passage as it stands when the last attempt still carries no usable replacement", async () => {
    const original = [
      "第一段写得像一份清单，逐条列出规矩。",
      "中间这一段没有人标出来，照原样留着。",
      "第三段把账又念了一遍，一文不差地念。",
      "结尾这一段也照原样留着，不许改动。",
    ].join("\n") + "\n";
    const requests = serve([
      toolCall("submit_chapter_edit_ranges", { ranges: [{ startLine: 1, endLine: 1 }, { startLine: 3, endLine: 3 }] }),
      text(" "), text(" "), text(" "),
    ]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, { language: "zh", contextPackage: context, proseChannel: "text" });

    // Two strict attempts tell the model what was missing; the last one keeps the chapter instead of failing.
    expect(requests).toHaveLength(4);
    expect(requests[2]!.messages.at(-1)!.content).toContain("没有找到第1、2处的替换正文");
    expect(result.revisedContent).toBe(original);
    expect(result.degraded).toContain("第1、2处");
  });

  it("refuses a whole-chapter rewrite that arrives in place of the cited passages", async () => {
    const original = [
      "第一段写得像一份清单，逐条列出规矩。",
      "中间这一段没有人标出来，照原样留着。",
      "第三段把账又念了一遍，一文不差地念。",
      "结尾这一段也照原样留着，不许改动。",
    ].join("\n") + "\n";
    const wholeChapter = [
      "第一章　规矩",
      "老周把规矩说了个大概，又把后面几天的经过从头讲了一遍。",
      "第二天他照着做了一遍，把每一条都记在心里。",
      "第三天他又做了一遍，确认自己没有漏掉任何一条。",
      "第四天他开始教别人怎么做这件事。",
      "第五天这件事传遍了整条街。",
      "第二章　偏园",
      "他搬到沟对面的小药园，开始了新的差事。",
      "宋青禾给了他四块灵石作为修苗的报酬。",
    ].join("\n\n");
    const requests = serve([
      toolCall("submit_chapter_edit_ranges", { ranges: [{ startLine: 1, endLine: 1 }, { startLine: 3, endLine: 3 }] }),
      text(wholeChapter), text(wholeChapter), text(wholeChapter),
    ]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, { language: "zh", contextPackage: context, proseChannel: "text" });

    // Nothing is bound, so the chapter keeps every byte and says which passages stayed.
    expect(requests).toHaveLength(4);
    expect(result.revisedContent).toBe(original);
    expect(result.degraded).toContain("第1、2处");
  });

  it("rejects an unmarked whole-chapter rewrite on a strict round and keeps the original passage on the last", async () => {
    const selected = "这段要改。";
    const original = `开头。\n\n${selected}\n\n结尾。\n`;
    const long = Array.from({ length: 120 }, (_, i) => `第${i + 1}条规矩写得清清楚楚。`).join("\n");
    const requests = serve([text(long), text(long), text("改好了。")]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, {
      language: "zh", contextPackage: context, targetText: selected, proseChannel: "text",
    });

    expect(requests).toHaveLength(3);
    expect(requests[1]!.messages.at(-1)!.content).toContain("只交被指出的这一处替换正文");
    expect(result.revisedContent).toBe("开头。\n\n改好了。\n\n结尾。\n");
  });

  it("drops an unknown passage marker and its following lines on the last attempt", async () => {
    const original = [
      "第一段写得像一份清单，逐条列出规矩。",
      "中间这一段没有人标出来，照原样留着。",
      "第三段把账又念了一遍，一文不差地念。",
      "结尾这一段也照原样留着，不许改动。",
    ].join("\n") + "\n";
    const requests = serve([
      toolCall("submit_chapter_edit_ranges", { ranges: [{ startLine: 1, endLine: 1 }, { startLine: 3, endLine: 3 }] }),
      text("【第1处】\n第一段改后。"),
      text("【第1处】\n第一段改后。"),
      text("【第1处】\n第一段改后。\n【第3处】不该存在的文字。\n这段散落的文字也不该出现。\n【第2处】\n第三段改后。"),
    ]);
    const result = await reviser().reviseChapter("/tmp", original, 1, [], "spot-fix", undefined, {
      language: "zh", contextPackage: context, proseChannel: "text",
    });

    expect(requests).toHaveLength(4);
    expect(result.degraded).toBeUndefined();
    expect(result.revisedContent).toBe([
      "第一段改后。",
      "中间这一段没有人标出来，照原样留着。",
      "第三段改后。",
      "结尾这一段也照原样留着，不许改动。",
    ].join("\n") + "\n");
  });

  it("states the length gap in words and keeps the nearest complete rewrite", async () => {
    const attempts = ["one two three four five six seven", "```\nChapter 1: Kept\n\none two three four five six\n```", "one two three four five six seven eight nine"];
    const requests = serve(attempts.map((attempt) => text(attempt)));
    const candidates: string[] = [];
    const spec = buildLengthSpec(4, "en", { minChapterLength: 3, maxChapterLength: 4 });
    const options = { language: "en" as const, contextPackage: context, lengthSpec: spec, chapterTitle: "Kept", proseChannel: "text" as const };
    const result = await reviser().reviseChapter("/tmp", "alpha beta gamma delta epsilon", 1, [], "rewrite", undefined, {
      ...options, keepNearestLength: true, onCandidate: async (candidate) => { candidates.push(candidate); },
    });

    expect(requests).toHaveLength(3);
    expect(requests.every((request) => (request.tools ?? []).length === 0)).toBe(true);
    expect(requests[0]!.temperature).toBe(0.7);
    expect(requests[0]!.messages.find((message) => message.role === "system")!.content).toContain("Reply with the complete revised chapter as plain prose");
    expect(requests[1]!.messages.at(-1)!.content).toContain("the chapter would come to 7 words; write at least 3 fewer");
    expect(result).toMatchObject({ revisedContent: "one two three four five six", wordCount: 6 });
    expect(candidates).toEqual([attempts[0], "one two three four five six", attempts[2]]);

    serve(attempts.map((attempt) => text(attempt)));
    await expect(reviser().reviseChapter("/tmp", "alpha beta gamma delta epsilon", 1, [], "rewrite", undefined, options))
      .rejects.toMatchObject({ code: "CHAPTER_LENGTH_OUT_OF_RANGE" });
  });
});
