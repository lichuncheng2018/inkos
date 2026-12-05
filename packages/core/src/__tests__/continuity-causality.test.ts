import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { ContinuityAuditor, CHAPTER_CAUSALITY } from "../agents/continuity.js";
import { createLLMClient } from "../llm/provider.js";
import { fixtureToolCalls, isReviewReadback } from "./tool-call-fixtures.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const sampleDirectory = join(repoRoot, "tmp", "production-voice-20261205", "independent-2");

// Stable excerpts keep the regressions runnable when the local production scratch directory is absent.
const kilnFallback = `# 第1章 裂尺偏了一格

尺子说这块砖窄了半分，可砖面釉色烧得透亮，棱线挺括，怎么看都是好砖。

她换了个手，重新卡了一次。这回差得更多，读数又跳了一格。

她把尺凑到眼前。尺沿上那道旧裂纹，比她上回记的深了一截，缠裂纹的铜丝也松了，难怪读数忽高忽低，没个准头。

她把裂尺卡上这块砖，读数偏低一格。一块砖还说不准，是砖够宽，还是尺自己偏了。她抱着砖进库门，上月同一副模子出的一批砖码在里头，那批入库时这把尺还没裂，齐四一块块验过才收的。她抽出一块，两块并排一卡，裂尺卡出来的数一个样，都低一格。

验过的砖也低一格，低下去的这格就只能是尺的。

她拿这块好砖当活样板，回头把第一垛重新验了一遍，每块读数都往上添回这一格偏量。添完，多数砖落回了合格的格子里，只有两块，添了还是差得远。

“杜叔，这两块不成，得退。其余的都好，不用整垛拉回去。”`;

const tramFallback = `# 第1章 空菜筐

许霁往站台角落里抬了抬下巴。那儿摞着三个空菜筐，蓝边，有一个缺了口，拿塑料绳捆成一串。他天天在这儿停车，认得这摞筐——菜摊家的，早上出摊嫌沉，撂在站台角上，收摊回来再拎走。

“你妈的筐在这儿。她早上撂下的，晚上准得回来取。东门进不来，只能从北门绕。”

梁婶说：“你妈收摊早了，准是绕到桥头买那家卤豆干去了，她跟那家老板娘能唠半个钟头。你出北门往右，顺着围墙根那条道迎，一准撞上。”

许霁看了眼表，二十二点三十四。“还有六分钟。”老周在前面敲了敲仪表盘。

北门外那条道黑黢黢的，先是晃出一个人影，接着是两个。小陶搀着她妈，走得飞快。

娘俩赶到车门口，小陶先跳上来，回身把她妈拽上来。老太太顺手把站台角上那串空筐也捞了，一手一个，动作比姑娘还利索。

“二十二点四十，走了。”老周看了看表，关门，起步。`;

type LineRange = { startLine: number; endLine: number };

type CausalClaim = {
  label: string;
  claim: string;
  evidence: LineRange[];
  contraryEvidence: LineRange[];
  contraryEvidenceNote: string;
  outcomeLines: LineRange[];
  inference: string;
  extent: string;
  outcome: string;
  status: "supported" | "issue" | "observation" | "unavailable";
  summary: string;
};

type CausalAudit = {
  disposition: "issue" | "resolved" | "unavailable";
  summary: string;
  dispositionLines: LineRange[];
  claims: CausalClaim[];
};

async function sample(name: string, fallback: string): Promise<string> {
  try {
    return await readFile(join(sampleDirectory, `${name}.md`), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return fallback;
  }
}

function lineRange(content: string, excerpt: string): LineRange {
  const lines = content.split(/\r?\n/u);
  const index = lines.findIndex(line => line.includes(excerpt));
  if (index < 0) throw new Error(`Sample does not contain citation: ${excerpt}`);
  return { startLine: index + 1, endLine: index + 1 };
}

async function reviewWithFixture(
  content: string,
  reviewObservations: Array<Record<string, unknown>>,
  causalAudit?: CausalAudit,
  options: { planOnly?: boolean } = {},
) {
  const requests: Array<{ messages: Array<{ role: string; content: string }>; tools: Array<{ function: { name: string; parameters: { properties: Record<string, unknown> } } }> }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const name = body.tools[0].function.name;
    if (!isReviewReadback(body.messages)) requests.push(body);
    response.writeHead(200, { "Content-Type": "application/json" });
    const result = name === "submit_chapter_causality"
      ? causalAudit
      : { summary: "Reviewed chapter dimensions separately.", observations: reviewObservations };
    if (!result) throw new Error("The causal audit fixture was not supplied.");
    response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: {
      tool_calls: fixtureToolCalls(name, result, `review-${requests.length}`, body.messages),
    } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as { port: number }).port;
    const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture",
      apiKey: "fixture", baseUrl: `http://127.0.0.1:${port}/v1`, apiFormat: "chat", stream: false, thinkingBudget: 0 });
    const result = await new ContinuityAuditor({ client, model: "fixture", projectRoot: tmpdir() }).auditChapter(
      "", content, 1, undefined, { language: "zh", contextPackage: { chapter: 1, selectedContext: [] }, ...options },
    );
    return { result, requests };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
}

function causalInputFrom(request: { messages: Array<{ role: string; content: string }> }) {
  const lastUser = request.messages.filter(message => message.role === "user").at(-1)!;
  return JSON.parse(lastUser.content) as { numberedLines: string; previousCausalQuestions?: unknown[] };
}

describe("ContinuityAuditor causal review", () => {
  it("uses a focused structured causal read only for a full chapter review", async () => {
    const draft = "她看见门闩松了，转身去找木楔。木楔抵住门后，门不再晃。";
    const causalAudit: CausalAudit = {
      disposition: "resolved",
      summary: "木楔针对松动门闩，抵住后门不再晃。",
      dispositionLines: [lineRange(draft, "门闩松了"), lineRange(draft, "门不再晃")],
      claims: [{
        label: "latch-repair",
        claim: "门闩松动后用木楔抵住，门停止晃动。",
        evidence: [lineRange(draft, "门闩松了")],
        contraryEvidence: [],
        contraryEvidenceNote: "本章没有显示与门闩状态相反的证据。",
        outcomeLines: [lineRange(draft, "门不再晃")],
        inference: "门闩松动可以解释门晃，楔住后能限制其活动。",
        extent: "只处理这扇门的门闩。",
        outcome: "木楔抵住门后，门不再晃。",
        status: "supported",
        summary: "局部证据、处理范围与结果相符。",
      }],
    };
    const full = await reviewWithFixture(draft, [], causalAudit);
    expect(full.requests).toHaveLength(2);
    const generalRequest = full.requests.find(request => request.tools[0]!.function.name === "submit_chapter_review")!;
    const causalRequest = full.requests.find(request => request.tools[0]!.function.name === "submit_chapter_causality")!;
    const generalSystem = generalRequest.messages.filter(message => message.role === "system").map(message => message.content).join("\n");
    const causalSystem = causalRequest.messages.filter(message => message.role === "system").map(message => message.content).join("\n");
    expect(generalSystem).toContain("故事吸引力、语言自然度、人物可信度与情绪合宜度");
    expect(generalSystem).toContain("不要让一个维度抵消另一个，也不要合成总分");
    expect(generalSystem).not.toContain("沿四个环节检查本章有分量的因果链");
    expect(causalSystem).toContain("一次吻合的对照只支持当次结论");
    expect(causalRequest.tools[0]!.function.parameters.properties).toHaveProperty("claims");
    expect(causalInputFrom(causalRequest).numberedLines).toContain("门闩松了");
    expect(full.result.observations).toContainEqual(expect.objectContaining({ code: CHAPTER_CAUSALITY, assessment: "resolved" }));
    expect(full.result.observations).not.toContainEqual(expect.objectContaining({ code: `${CHAPTER_CAUSALITY}-latch-repair` }));

    const planOnly = await reviewWithFixture(draft, [], undefined, { planOnly: true });
    expect(planOnly.requests.some(request => request.tools[0]!.function.name === "submit_chapter_causality")).toBe(false);
  });

  it("keeps the kiln draft's valid calibration reference while reporting unstable evidence and unchecked scope separately", async () => {
    const draft = await sample("kiln-toll", kilnFallback);
    const causalAudit: CausalAudit = {
      disposition: "issue",
      summary: "同模旧砖支持样板校准，但固定偏差的可重复性有限；全车合格结论超出首垛复验范围。",
      dispositionLines: [lineRange(draft, "读数又跳了一格"), lineRange(draft, "第一垛重新验了一遍"), lineRange(draft, "其余的都好")],
      claims: [
        {
          label: "unstable-calibration",
          claim: "裂尺可按固定一格校正并复验首垛。",
          evidence: [lineRange(draft, "读数又跳了一格"), lineRange(draft, "读数忽高忽低")],
          contraryEvidence: [lineRange(draft, "那批入库时这把尺还没裂"), lineRange(draft, "裂尺卡出来的数一个样，都低一格")],
          contraryEvidenceNote: "同模、旧尺验收的砖是有效对照，但只证明本次匹配测试；不能证明已观察到波动的读数可重复。",
          outcomeLines: [lineRange(draft, "每块读数都往上添回这一格偏量")],
          inference: "同模旧砖支持这一样板测量低一格，但重新卡同一块砖的读数有波动，正文没有确认固定补一格能稳定复现。",
          extent: "证据验证一块好砖和师父对这块样板的复核；它支持样板校准，不覆盖量具重复性。",
          outcome: "首垛按一格补偿复验；测量重复性仍是局部不确定，不足以单独否定同模对照。",
          status: "observation",
          summary: "匹配样本有效，但已观察到读数跳格，固定偏差的重复性未证实；记为受限观察，不否定样板本身。",
        },
        {
          label: "uncovered-stacks",
          claim: "除两块坏砖外，整车其余火砖都合格。",
          evidence: [lineRange(draft, "回头把第一垛重新验了一遍")],
          contraryEvidence: [lineRange(draft, "第一垛的砖"), lineRange(draft, "好砖一垛垛进了库")],
          contraryEvidenceNote: "文本把复验限定在第一垛，却说其余全好并让多垛入库。",
          outcomeLines: [lineRange(draft, "其余的都好"), lineRange(draft, "好砖一垛垛进了库")],
          inference: "第一垛的结果被外推到整车其他垛。",
          extent: "只复验第一垛；其他垛的砖没有显示在复验范围内。",
          outcome: "整车其他垛也被作为合格砖卸入库。",
          status: "issue",
          summary: "合格结论超出实际复验范围，其他垛有坏砖的风险没有被覆盖。",
        },
      ],
    };
    const { result, requests } = await reviewWithFixture(draft, [], causalAudit);
    const causalRequest = requests.find(request => request.tools[0]!.function.name === "submit_chapter_causality")!;
    const input = causalInputFrom(causalRequest);
    expect(input.numberedLines).toContain("那批入库时这把尺还没裂");
    expect(result.observations.map(item => item.code)).toEqual([
      CHAPTER_CAUSALITY,
      `${CHAPTER_CAUSALITY}-unstable-calibration`,
      `${CHAPTER_CAUSALITY}-uncovered-stacks`,
    ]);
    expect(result.observations.find(item => item.code === `${CHAPTER_CAUSALITY}-unstable-calibration`))
      .toMatchObject({ assessment: "observation", category: "quality" });
    const calibration = result.observations.find(item => item.code === `${CHAPTER_CAUSALITY}-unstable-calibration`)!;
    // Contrary evidence stays out of the edit targets so a repair cannot rewrite the span between the two scenes.
    expect(calibration.sourceRefs?.map(ref => ref.quote).join("\n")).not.toContain("那批入库时这把尺还没裂");
    expect(calibration.summary).toContain("反证见第");
    expect(calibration.summary).toContain("同模、旧尺验收的砖是有效对照");
    expect(result.observations.find(item => item.code === `${CHAPTER_CAUSALITY}-uncovered-stacks`))
      .toMatchObject({ assessment: "issue", category: "quality" });
    expect(result.observations.find(item => item.code === `${CHAPTER_CAUSALITY}-uncovered-stacks`)?.sourceRefs)
      .toEqual(expect.arrayContaining([expect.objectContaining({ quote: expect.stringContaining("其余的都好") })]));
  });

  it("tracks a counted object through the last-tram outcome without recasting the valid inference as a causal issue", async () => {
    const draft = await sample("last-tram", tramFallback);
    const causalAudit: CausalAudit = {
      disposition: "resolved",
      summary: "空筐和梁婶的路线判断支撑接人结果；筐的数量写法有局部歧义，不改写团聚结果。",
      dispositionLines: [lineRange(draft, "筐还在，说明人还没回来拿"), lineRange(draft, "娘俩赶到车门口")],
      claims: [
        {
          label: "north-gate-meeting",
          claim: "母亲收摊后未回站台取筐，小陶从北门绕行可以接到她。",
          evidence: [lineRange(draft, "收摊回来再拎走"), lineRange(draft, "筐还在，说明人还没回来拿"), lineRange(draft, "桥头买那家卤豆干")],
          contraryEvidence: [lineRange(draft, "东门啊，一直都走东门")],
          contraryEvidenceNote: "母亲平时走东门，但其封闭已被许霁确认；梁婶的熟人判断补上可能路线。",
          outcomeLines: [lineRange(draft, "小陶搀着她妈，走得飞快"), lineRange(draft, "二十二点四十，走了")],
          inference: "空筐支持她尚未回来取；东门封闭与梁婶的熟人路线判断支撑从北门迎接。",
          extent: "推断限定在接人路线与这趟末班车的时间范围。",
          outcome: "母女在二十二点四十前赶到车门并上车。",
          status: "supported",
          summary: "线索、路线、行动和接车结果相互支持。",
        },
        {
          label: "basket-count",
          claim: "老太太取走了先前交代的三只捆成一串的菜筐。",
          evidence: [lineRange(draft, "那儿摞着三个空菜筐")],
          contraryEvidence: [lineRange(draft, "那串空筐也捞了，一手一个")],
          contraryEvidenceNote: "可以理解为塑料袋与整串筐各占一只手；“一手一个”也可能被读成只拿两只筐。",
          outcomeLines: [lineRange(draft, "那串空筐也捞了，一手一个")],
          inference: "取回整串筐的主动作写明，但具体手持方式与三只的数量没有说透。",
          extent: "只影响局部持物数量，不影响母女接上车。",
          outcome: "老太太取走那串筐；具体是否三只都在手上略有歧义。",
          status: "observation",
          summary: "这是受限的数量/持物歧义，主结果仍成立。",
        },
      ],
    };
    const { result, requests } = await reviewWithFixture(draft, [], causalAudit);
    const causalRequest = requests.find(request => request.tools[0]!.function.name === "submit_chapter_causality")!;
    const numbered = causalInputFrom(causalRequest).numberedLines;
    expect(numbered).toContain("筐还在，说明人还没回来拿");
    expect(numbered).toContain("桥头买那家卤豆干");
    expect(result.observations.map(item => item.code)).toEqual([CHAPTER_CAUSALITY, `${CHAPTER_CAUSALITY}-basket-count`]);
    expect(result.observations[0]).toMatchObject({ assessment: "resolved", category: "quality" });
    expect(result.observations.find(item => item.code === `${CHAPTER_CAUSALITY}-basket-count`)).toMatchObject({ assessment: "observation", category: "quality" });
    expect(result.observations.find(item => item.code === `${CHAPTER_CAUSALITY}-basket-count`)?.sourceRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ quote: expect.stringContaining("三个空菜筐") }),
        expect.objectContaining({ quote: expect.stringContaining("一手一个") }),
      ]),
    );
  });

  it("marks the full audit unavailable when the focused causal check cannot settle a required chain", async () => {
    const draft = "她把证据收好，等明天再查。";
    const causalAudit: CausalAudit = {
      disposition: "unavailable",
      summary: "本章没有提供足以核验该判断的前置证据。",
      dispositionLines: [],
      claims: [{
        label: "missing-premise",
        claim: "她是否由证据推出当前结论无法判断。",
        evidence: [],
        contraryEvidence: [],
        contraryEvidenceNote: "本章没有可供比对的前因或反证。",
        outcomeLines: [],
        inference: "缺少前置证据。",
        extent: "当前来源只有等待动作。",
        outcome: "是否有后续结果无法判断。",
        status: "unavailable",
        summary: "现有来源不足以判断。",
      }],
    };
    const { result } = await reviewWithFixture(draft, [], causalAudit);
    expect(result.unavailable).toBe(true);
    expect(result.observations).toContainEqual(expect.objectContaining({
      code: CHAPTER_CAUSALITY, assessment: "unavailable", category: "quality",
    }));
  });
});
