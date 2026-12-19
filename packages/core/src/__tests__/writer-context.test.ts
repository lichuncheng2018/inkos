import { describe, expect, it } from "vitest";
import { previousChapterTail, renderWriterContext, selectWriterContext } from "../utils/writer-context.js";
import { splitChapterMemoBody } from "../utils/narrative-control.js";

const entry = (source: string, excerpt: string, protection: "protected" | "compressible" = "compressible") => ({ source, reason: "selected", excerpt, protection });
const fact = (subject: string, object: string, from: number, until?: number) => entry(
  `runtime/current_state#${subject}`,
  [`subject: ${subject}`, "predicate: 持有", `object: ${object}`, `validFromChapter: ${from}`, ...(until === undefined ? [] : [`validUntilChapter: ${until}`])].join("\n"),
);
const memo = { goal: "陈平用养气丹换到柴房的钥匙", body: "### 展开｜柴房｜陈平、周茂\n周茂要价。", threadRefs: ["H2"] };

describe("chapter memo writer projection", () => {
  it("keeps the negotiation in the writing task and the balance in continuity notes", () => {
    expect(splitChapterMemoBody([
      "## 场次", "### 展开｜档口", "- 张椿承答应坏卡先找他，凭板号追溯，梁老板给留货条。",
      "## 备注", "- 托管本金一万亿，本章零支出。", "### 期末", "- 未付订金。",
    ].join("\r\n"))).toEqual({
      scenes: "## 场次\n### 展开｜档口\n- 张椿承答应坏卡先找他，凭板号追溯，梁老板给留货条。",
      notes: "- 托管本金一万亿，本章零支出。\n### 期末\n- 未付订金。",
    });
  });

  it("does not discard prose or subsequent task sections from existing memos", () => {
    expect(splitChapterMemoBody("The owner accepts the receipt.")).toEqual({
      scenes: "The owner accepts the receipt.", notes: "",
    });
    expect(splitChapterMemoBody("## Scenes\nReturn it.\n## Notes\nNo payment yet.\n## Ending\nThe owner closes the door.")).toEqual({
      scenes: "## Scenes\nReturn it.\n\n## Ending\nThe owner closes the door.", notes: "No payment yet.",
    });
    const legacy = "## 场次\n### 展开｜茶馆｜约700字\n盯梢的人认出了账房。\n### 展开｜旧宅｜约1200字\n他拿回账册。\n## 备注\n账册没有损坏。";
    expect(splitChapterMemoBody(legacy)).toEqual({
      scenes: "## 场次\n### 展开｜茶馆｜约700字\n盯梢的人认出了账房。\n### 展开｜旧宅｜约1200字\n他拿回账册。",
      notes: "账册没有损坏。",
    });
  });
});

describe("writer context view", () => {
  it("projects an indexed author brief while retaining chapter facts, voice, and protected canon", () => {
    const intent = [
      "# 创书文档",
      "| 叙事基调 | 从容、克制 |",
      "## 3. 叙事视角", "第三人称贴近陈平。",
      "# 章卡",
      "## 第1章：钥匙", "陈平用养气丹换到柴房钥匙。",
      "## 第2章：商队", "富商会说出暗号。",
      "# 连续性", "每章结算后台账本和登记流程。",
    ].join("\n");
    const entries = [
      entry("story/author_intent.md", intent, "protected"),
      entry("story/current_focus.md", "先把眼前的交换写实。", "protected"),
      entry("story/outline/story_frame.md#document", "全书规划", "protected"),
      entry("story/outline/volume_map.md#chapter1", "## 第1章\n陈平换到钥匙。", "protected"),
      entry("story/parent_canon.md", "传承只能由主角本人触发。", "protected"),
      fact("陈平", "养气丹一枚", 0),
    ];
    const scoped = selectWriterContext(entries, { chapterNumber: 1, memo, hasStructuredBookRules: true });
    expect(scoped.direction.find(item => item.source === "story/current_focus.md")?.excerpt).toBe("先把眼前的交换写实。");
    const authorExcerpt = scoped.direction.find(item => item.source === "story/author_intent.md")?.excerpt;
    expect(authorExcerpt).toContain("从容、克制");
    expect(authorExcerpt).toContain("第三人称贴近陈平。");
    expect(authorExcerpt).toContain("陈平用养气丹换到柴房钥匙。");
    expect(authorExcerpt).not.toMatch(/暗号|后台账本/u);
    const reference = renderWriterContext(scoped, "zh");
    expect(reference).toContain("传承只能由主角本人触发。");
    expect(reference).toContain("养气丹一枚");
    expect(reference).not.toContain("全书规划");
    expect(scoped.outline).toEqual([]);
    expect(selectWriterContext(entries, { chapterNumber: 1, memo }).direction[0]?.excerpt).toContain("后台账本");
  });

  it("keeps global author direction and the active chapter without handing the writer later chapter scenes", () => {
    const source = [
      "全书用第一人称。",
      "## 设定", "三次强化后可以永久维持。",
      "## 第1章：初试", "一次强化等于三十日苦练。",
      "### 场内证据", "第一次当场挡住剑气。",
      "## 第2章：重试", "富商会说出暗号。",
      "### 场内证据", "把暗号交给商队。",
      "## 第二卷：外出（第51—100章）", "暗线交给千帆商会。",
      "## 文风", "沿用人物平时说话的口气。",
    ].join("\n");
    const direction = selectWriterContext([entry("story/author_intent.md", source)], { chapterNumber: 1, memo }).direction[0]?.excerpt;
    expect(direction).toContain("全书用第一人称。");
    expect(direction).toContain("三次强化后可以永久维持。");
    expect(direction).toContain("第一次当场挡住剑气。");
    expect(direction).toContain("沿用人物平时说话的口气。");
    expect(direction).not.toContain("暗号");
    expect(direction).not.toContain("千帆商会");
  });

  it("keeps standing and current-chapter intent plus selected protected canon while excluding other chapter sections", () => {
    const distant = Array.from({ length: 80 }, (_, index) => `第2章细纲补充 ${index}：商队以后会使用暗号。`).join("\n");
    const intent = [
      "全书采用第一人称，主角只叙述自己当下知道的事。",
      "## 固定设定", "门派每月初一发放俸禄。",
      "## 第1章：开篇", "主角必须亲手救下受伤的孩子。",
      "## 第2章：商队", distant,
    ].join("\n");
    const canon = entry("story/parent_canon.md", "传承只能由主角本人触发。", "protected");
    const view = selectWriterContext([
      entry("story/author_intent.md", intent, "protected"),
      canon,
    ], { chapterNumber: 1, memo });
    const direction = view.direction[0]!.excerpt!;
    const rendered = renderWriterContext(view, "zh");

    expect(direction).toContain("全书采用第一人称");
    expect(direction).toContain("门派每月初一发放俸禄");
    expect(direction).toContain("亲手救下受伤的孩子");
    expect(direction).not.toContain("商队以后会使用暗号");
    expect(direction.length).toBeLessThan(intent.length / 2);
    expect(rendered).toContain("传承只能由主角本人触发");
  });

  it("recognises numbered and combined voice headings and leaves the planner's working proposal out", () => {
    const intent = [
      "# 创书文档",
      "## 3. 视角", "第三人称贴近陈平。",
      "## 4. 文风、章名与爽点节奏", "人物说人话。",
      "# 章纲",
      "## 第1章：钥匙", "陈平用养气丹换到柴房钥匙。",
      "## 第2章：他的语言天赋", "富商会说出暗号。",
      "# 十、连续性资料",
      "## 1. 每日台账", "每章结算后台账本。",
    ].join("\n");
    const scoped = selectWriterContext([
      entry("story/author_intent.md", intent, "protected"),
      entry("story/snapshots/1/production_plan.json", "{\"remainingStage\":\"第九章才揭晓的底牌\"}", "protected"),
    ], { chapterNumber: 1, memo, hasStructuredBookRules: true });
    const excerpt = scoped.direction[0]!.excerpt!;
    expect(excerpt).toContain("第三人称贴近陈平。");
    expect(excerpt).toContain("人物说人话。");
    expect(excerpt).toContain("陈平用养气丹换到柴房钥匙。");
    expect(excerpt).not.toMatch(/暗号|后台账本/u);
    expect(Object.values(scoped).flat().map((item) => item.source)).not.toContain("story/snapshots/1/production_plan.json");
    expect(renderWriterContext(scoped, "zh")).not.toContain("底牌");
  });

  it("leaves out a numbered volume section assigned to later chapters when the brief is not indexed", () => {
    const source = [
      "全书用第三人称。",
      "## 2. 第一卷：入门（第1—50章）", "杂役院里站稳脚跟。",
      "## 3. 第二卷：外出（第51—100章）", "暗线交给千帆商会。",
    ].join("\n");
    const direction = selectWriterContext([entry("story/author_intent.md", source)], { chapterNumber: 3, memo }).direction[0]?.excerpt;
    expect(direction).toContain("杂役院里站稳脚跟。");
    expect(direction).not.toContain("千帆商会");
  });

  const entries = [
    entry("runtime/chapter_memo", "memo text"),
    entry("story/style_guide.md", "style text"),
    entry("story/book_rules.md", "rules text"),
    entry("runtime/previous_chapter#ending", "previous ending"),
    entry("story/author_intent.md", "轻松好读"),
    fact("陈平", "养气丹一枚", 4),
    fact("陈平", "养气丹三枚", 2, 3),
    fact("周茂", "柴房钥匙", 4, 4),
    entry("story/roles/周茂.md", "周茂：杂役管事的侄子。"),
    entry("story/roles/钱贵.md", "钱贵：外门弟子。"),
    entry("story/outline/volume_map.md#a", "## 第1—3章 入门\n旧段落"),
    entry("story/outline/volume_map.md#b", "## 第4—6章 柴房\n当前段落"),
    entry("story/outline/story_frame.md", "世界：青石宗。"),
    entry("story/chapter_summaries.md#4", "陈平得了一枚\n养气丹。"),
    entry("runtime/referenced_hook#H2", "H2：柴房里的旧账本"),
    entry("story/pending_hooks.md#H2", "H2 duplicate"),
    entry("story/pending_hooks.md#H9", "H9：十年后的大比"),
    entry("research/notes.md", "杂项"),
  ];
  const view = selectWriterContext(entries, { chapterNumber: 5, memo });

  it("drops what the writer prompt renders itself and what this chapter cannot use", () => {
    const kept = Object.values(view).flat().map((item) => item.source);
    expect(kept).not.toContain("runtime/chapter_memo");
    expect(kept).not.toContain("story/style_guide.md");
    expect(kept).not.toContain("story/book_rules.md");
    expect(kept).not.toContain("runtime/previous_chapter#ending");
    // The memo names H2 and the referenced hook already carries it; H9 is a long-range plan.
    expect(view.threads.map((item) => item.source)).toEqual(["runtime/referenced_hook#H2"]);
    expect(view.direction.map((item) => item.source)).toEqual(["story/author_intent.md"]);
    expect(view.other.map((item) => item.source)).toEqual(["research/notes.md"]);
  });

  it("keeps facts that stand at the previous chapter and leaves out superseded ones", () => {
    expect(view.facts.map((item) => item.excerpt)).toEqual([
      expect.stringContaining("养气丹一枚"),
      expect.stringContaining("柴房钥匙"),
    ]);
  });

  it("keeps a cast member named by nickname or an explicit alias alongside a full name", () => {
    const cards = [
      entry("story/roles/主要角色/李自在.md", "# 李自在｜主角，坊市化名陈九"),
      entry("story/roles/主要角色/石大力.md", "# 石大力｜石头\n常帮李自在挑水。"),
      entry("story/roles/主要角色/柳承阳.md", "# 柳承阳｜收苗使\n认识石头。"),
      entry("story/roles/主要角色/葛九斤.md", "# 葛九斤｜老葛"),
    ];
    const cast = (goal: string) => selectWriterContext(cards, {
      chapterNumber: 1, memo: { goal, body: "", threadRefs: [] },
    }).roles;
    expect(cast("李自在和石头谈起下矿。")).toEqual(cards.slice(0, 2));
    expect(cast("柳承阳替李自在复测。石头催他去看玉简。")).toEqual(cards.slice(0, 3));
    expect(cast("李自在想起了石头。")).toEqual(cards.slice(0, 2));
    expect(cast("陈九向葛九斤问路。")).toEqual([cards[0], cards[3]]);
    expect(cast("李自在捡起一块石头，想起收苗使的规矩。")).toEqual([cards[0]]);
    expect(cast("李自在找老葛。")).toEqual([cards[0], cards[3]]);
    expect(cast("独自赶路。")).toEqual(cards);
  });

  it("narrows roles to the people the memo names and the outline to this chapter's stretch", () => {
    expect(view.roles.map((item) => item.source)).toEqual(["story/roles/周茂.md"]);
    expect(view.outline.map((item) => item.source)).toEqual(["story/outline/volume_map.md#b"]);
    const unnamed = selectWriterContext(entries, { chapterNumber: 5, memo: { ...memo, goal: "独自赶路", body: "路上无人。" } });
    expect(unnamed.roles).toHaveLength(2);
    const unranged = selectWriterContext([entry("story/outline/volume_map.md#x", "## 总纲\n没有章号")], { chapterNumber: 5, memo });
    expect(unranged.outline).toHaveLength(1);
  });

  it("renders facts as plain statements and only the sections that have content", () => {
    const rendered = renderWriterContext(view, "zh");
    expect(rendered).toContain("### 眼下的情况（截至上一章结束）\n- 陈平｜持有：养气丹一枚\n- 周茂｜持有：柴房钥匙");
    expect(rendered).toContain("### 前情\n- 第4章：陈平得了一枚 养气丹。");
    expect(rendered).toContain("### 本章要接的线\n- H2：柴房里的旧账本");
    expect(rendered).not.toContain("validFromChapter");
    expect(rendered).not.toContain("轻松好读");
    expect(renderWriterContext(selectWriterContext([], { chapterNumber: 1, memo }), "zh")).toBe("");
    expect(renderWriterContext(view, "en")).toContain("- 陈平 | 持有: 养气丹一枚");
  });
});

describe("previous chapter tail", () => {
  it("keeps whole closing paragraphs within the budget", () => {
    const body = ["第一段，很早的事。", "第二段，中间的事。", "第三段，最后的事。"].join("\n\n");
    expect(previousChapterTail(body, 20)).toBe("第二段，中间的事。\n\n第三段，最后的事。");
    expect(previousChapterTail(body, 5)).toBe("第三段，最后的事。");
    expect(previousChapterTail("甲。\r\n乙。", 100)).toBe("甲。\n\n乙。");
    expect(previousChapterTail(undefined)).toBe("");
  });
});
