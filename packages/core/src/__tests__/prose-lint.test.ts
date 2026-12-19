import { describe, expect, it } from "vitest";
import { lintChineseProse, proseLintObservations } from "../utils/prose-lint.js";
import { ObservationSchema } from "../models/observation.js";

const rules = (content: string) => lintChineseProse(content).map((finding) => finding.rule);
const chapter = (paragraphs: ReadonlyArray<string>) => `# 第3章 试药\n\n${paragraphs.join("\n\n")}\n`;

/** Twenty-four short paragraphs, half of them spoken, with uneven sentences. */
const lively = Array.from({ length: 12 }, (_, index) => [
  `老周把第${index + 1}筐炭往地上一墩，拍了拍手上的灰，冲他咧嘴。`,
  index % 2 === 0 ? "“还差几筐？”" : "“你倒是搭把手啊，愣着干啥！我这腰可经不起再来一趟了。”",
]).flat();

describe("Chinese prose lint", () => {
  it("reports nothing for a chapter carried by short spoken beats", () => {
    expect(lintChineseProse(chapter(lively))).toEqual([]);
    expect(lintChineseProse("")).toEqual([]);
  });

  it("quotes the sentence moulds and stock phrases it counts", () => {
    const findings = lintChineseProse([
      "他深吸一口气，心跳加速。这不是恐惧，而是兴奋。",
      "屋里没有灯，也没有人。他要的不是银子，而是一句准话。",
      "没有风，更没有声响。",
      "正想着，天色渐渐暗了下来。这就是他的全部家当。",
      "他的修仙之路才刚刚开始。",
    ].join("\n\n"));
    const byRule = new Map(findings.map((finding) => [finding.rule, finding]));
    expect([...byRule.keys()]).toEqual([
      "contrast-negation", "negation-run", "stock-reaction", "narrator-verdict", "empty-transition", "closing-formula", "mid-paragraph-stop",
    ]);
    expect(byRule.get("stock-reaction")!.quotes).toEqual(["他深吸一口气，心跳加速。"]);
    expect(byRule.get("contrast-negation")!.quotes).toEqual(["这不是恐惧，而是兴奋。", "他要的不是银子，而是一句准话。"]);
    expect(byRule.get("closing-formula")!.quotes).toEqual(["他的修仙之路才刚刚开始。"]);
  });

  it("does not count a turn of phrase a human author uses once", () => {
    expect(rules("他深吸一口气，推开了门。\n\n这不是恐惧，而是兴奋。\n\n屋里没有灯，也没有人。")).toEqual([]);
  });

  it("does not flag one natural contrast, but catches a repeated split denial and assertion", () => {
    expect(rules("陈平接过丹药，收进药瓶。\n\n不是多得了什么。\n\n是先前被人拿走的，终于回来了。")).toEqual([]);
    const [finding] = lintChineseProse([
      "不是多得了什么。",
      "是先前被人拿走的，终于回来了。",
      "不是日子变轻了。",
      "是压在身上的人终于走了。",
    ].join("\n\n"));
    expect(finding).toMatchObject({ rule: "split-contrast" });
    expect(finding.quotes).toHaveLength(2);
    // A plain denial followed by something else, and an answer to a question, are ordinary sentences.
    expect(rules("这不是他的包。周茂把包抢了回去。")).not.toContain("split-contrast");
    expect(rules("“是你拿的？”\n\n“不是我。”\n\n“是他。”")).toEqual([]);
  });

  it("flags planning vocabulary and repeated account recitals in narration only", () => {
    const findings = lintChineseProse([
      "D21这一天，期初余额是十二点。",
      "他算了算，一共三块灵石、两枚丹药，花掉一块，还剩两块灵石。",
      "算下来，合计五点收益，投了三点，余下两点，另有一枚丹药。",
      "“本章的账，一共三块、两枚、五点。”老周念道。",
    ].join("\n\n"));
    const byRule = new Map(findings.map((finding) => [finding.rule, finding]));
    expect(byRule.get("planning-register")!.quotes).toEqual(["D21这一天，期初余额是十二点。"]);
    expect(byRule.get("ledger-recital")!.quotes).toHaveLength(2);
  });

  it("measures the shape of a chapter told without anyone speaking", () => {
    const solitary = Array.from({ length: 24 }, (_, index) =>
      `他引着丹田里的灵气沿经脉走了第${index + 1}个周天，暖流缓缓沉入气海，法力又凝实了一分，周身的气感也跟着清晰了几分。`);
    const findings = lintChineseProse(chapter(solitary));
    const byRule = new Map(findings.map((finding) => [finding.rule, finding]));
    expect(byRule.get("sparse-dialogue")!.summary).toContain("只占 0%");
    expect(byRule.get("sparse-dialogue")!.summary).toContain("连着 24 段没有对话");
    expect(byRule.get("inner-sensation")!.quotes).toHaveLength(3);
    expect(byRule.get("repeated-opening")!.summary).toContain("“他”连续 24 段");
    expect(byRule.has("long-paragraph")).toBe(false);
  });

  it("reports paragraphs that run long for serial prose", () => {
    const long = "他把院里的柴一根一根码齐，又去井边打了两桶水，顺手把灶膛里的灰掏干净，再把晾在竹竿上的旧衣裳收进屋里叠好，等到日头偏西才想起早上那半块饼还揣在怀里没有动过，便靠着墙根坐下来慢慢地啃完了它。";
    expect(long.length).toBeGreaterThan(80);
    const findings = lintChineseProse(chapter([...lively.slice(0, 20), long, long, long]));
    expect(findings.map((finding) => finding.rule)).toEqual(["long-paragraph"]);
    expect(findings[0]!.summary).toContain("3 段");
  });

  it("turns findings into observations the chapter index accepts, for Chinese works only", () => {
    const content = "他深吸一口气，心跳加速。\n\n他的修仙之路才刚刚开始。";
    const observations = proseLintObservations(content, "zh", "chapter-3");
    expect(observations.map((observation) => observation.code)).toEqual(["prose-lint/stock-reaction", "prose-lint/closing-formula"]);
    for (const observation of observations) {
      expect(() => ObservationSchema.parse(observation)).not.toThrow();
      expect(observation).toMatchObject({ category: "quality", assessment: "observation" });
      for (const reference of observation.sourceRefs ?? []) {
        expect(reference.sourceId).toBe("chapter-3");
        expect(content).toContain(reference.quote);
      }
    }
    expect(proseLintObservations(content, "en", "chapter-3")).toEqual([]);
    expect(proseLintObservations(chapter(lively), "zh")).toEqual([]);
  });

  it("hears “” as dialogue and 【】 as a system prompt", () => {
    const panels = lively.map((paragraph) => paragraph.replace(/^“(.*)”$/u, "【$1】"));
    expect(rules(chapter(panels))).toContain("sparse-dialogue");
    expect(rules(chapter(panels))).not.toContain("panel-marks");
  });

  it("reports system prompts still in the old 『』 marks", () => {
    const [finding, ...rest] = lintChineseProse("『系统已激活』\n\n老周看了他一眼。\n\n“他说『走』就走？”");
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ rule: "panel-marks", quotes: ["『系统已激活』"] });
  });

  it("keeps panel text, dialogue endings and real paragraph breaks intact", () => {
    const clean = [
      "【每日一次。可积攒。】他又看了一遍。",
      "“还早呢。”他指了指窗外。",
      "怎么又是我？他看了眼木牌，没看错。",
      "他把桶放下。",
      "天亮了。",
    ];
    expect(rules(clean.join("\r\n"))).not.toContain("mid-paragraph-stop");
    expect(rules("【今日一次。可积攒。】他想了想。  还是算了。")).toContain("mid-paragraph-stop");
  });

  it("reports paragraphs broken by a full stop in the middle", () => {
    const stopped = [
      "老周推开门。屋里很暗，桌上放着一封信。",
      "信封上没写名字。他拆开看了一眼，眉头皱了起来。",
      "院里的狗叫了两声。他把信揣进怀里，转身出门。",
      "天快黑了。路上没什么人，走得很快。",
    ];
    const findings = lintChineseProse(chapter([...lively.slice(0, 20), ...stopped]));
    expect(findings.map((finding) => finding.rule)).toEqual(["mid-paragraph-stop"]);
    expect(findings[0]!.summary).toContain("4 段");
    expect(findings[0]!.quotes).toEqual(stopped);
    // A full stop that only closes the paragraph, or closes a line of dialogue, is the author's habit.
    expect(rules(chapter([...lively.slice(0, 20), "他把信揣进怀里，转身出门。", "“我这腰可经不起再来一趟了。”"]))).toEqual([]);
  });
});
