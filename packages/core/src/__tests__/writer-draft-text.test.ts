import { describe, expect, it } from "vitest";
import { parseChapterDraftText, parseChapterPlanConflict } from "../agents/writer.js";
import { renderChapterDocument } from "../utils/chapter-document.js";

describe("parseChapterDraftText", () => {
  it("accepts only a standalone bounded planner-conflict response", () => {
    expect(parseChapterPlanConflict("  CHAPTER_PLAN_CONFLICT: event B requires an event C that is forbidden here  ")).toBe("event B requires an event C that is forbidden here");
    expect(parseChapterPlanConflict("CHAPTER_PLAN_CONFLICT: conflict\n正文")).toBeUndefined();
    expect(parseChapterPlanConflict(`CHAPTER_PLAN_CONFLICT: ${"x".repeat(501)}`)).toBeUndefined();
    expect(parseChapterPlanConflict("正文 CHAPTER_PLAN_CONFLICT: conflict")).toBeUndefined();
  });
  it("keeps the generated opening after a gateway thought block and numbered title", () => {
    expect(parseChapterDraftText("<think>工作笔记</think>第1章 星穹初试\n\n【星穹已激活】")).toEqual({
      title: "星穹初试", content: "【星穹已激活】",
    });
    expect(renderChapterDocument(1, "星穹初试", "# 第1章 星穹初试\n\n<think>工作笔记</think>第1章 还剩这一种\n\n【星穹已激活】", "zh"))
      .toBe("# 第1章 星穹初试\n\n【星穹已激活】");
  });
  it("takes the title from a numbered heading and keeps the prose intact", () => {
    expect(parseChapterDraftText("第1章 先把修为翻一倍\n\n第1日，子时。\n\n他数了两遍灵石。")).toEqual({
      title: "先把修为翻一倍",
      content: "第1日，子时。\n\n他数了两遍灵石。",
    });
    expect(parseChapterDraftText("# 第一章：翻倍\n\n正文。")).toEqual({ title: "翻倍", content: "正文。" });
    expect(parseChapterDraftText("Chapter 3: The Receipt\n\nMara returns it.")).toEqual({ title: "The Receipt", content: "Mara returns it." });
  });

  it("ignores a code fence, a one-line preamble and quote marks around the title", () => {
    expect(parseChapterDraftText("```markdown\n第2章 《灵草》\n\n正文。\n```")).toEqual({ title: "灵草", content: "正文。" });
    expect(parseChapterDraftText("以下是第2章：\n\n第2章 灵草\n\n正文。")).toEqual({ title: "灵草", content: "正文。" });
    expect(parseChapterDraftText("Here is the chapter:\n\nChapter II The Letter\n\nMara opens it.", 2)).toEqual({ title: "The Letter", content: "Mara opens it." });
  });

  it("drops stray text before the title, on its own line or glued to the title line", () => {
    expect(parseChapterDraftText("Oops, a stray line. Re-running the check.第1章 我还有机会吗\n\n手机震了一下。")).toEqual({ title: "我还有机会吗", content: "手机震了一下。" });
    expect(parseChapterDraftText("好的，重新检查一遍。\n\n第2章 灵草\n\n正文。")).toEqual({ title: "灵草", content: "正文。" });
    expect(parseChapterDraftText("他点头。第3章要怎么写，他不知道。\n\n门开了。")).toEqual({ content: "他点头。第3章要怎么写，他不知道。\n\n门开了。" });
  });

  it("drops a remark about the writing task that precedes untitled prose", () => {
    expect(parseChapterDraftText("好的，以下是修订后的正文：\n门外有人敲门。")).toEqual({ content: "门外有人敲门。" });
    expect(parseChapterDraftText("我会按本书文风修订这一场。第五天天还没亮，他就醒了。\n\n面板刷新了。")).toEqual({ content: "第五天天还没亮，他就醒了。\n\n面板刷新了。" });
  });

  it("keeps the last version when the chapter is written twice under the same heading", () => {
    const first = "他推开门。".repeat(50);
    const second = "他走进屋里。".repeat(50);
    expect(parseChapterDraftText(`第1章 灵草\n\n${first}\n\n第1章 灵草\n\n${second}`)).toEqual({ title: "灵草", content: second });
    expect(parseChapterDraftText(`第1章 灵草\n\n${first}第1章 灵草\n\n${second}`)).toEqual({ title: "灵草", content: second });
    expect(parseChapterDraftText(`第1章 灵草\n\n${first}\n\n第1章 灵草\n\n他停下。`)).toEqual({ title: "灵草", content: `${first}\n\n第1章 灵草\n\n他停下。` });
    const quoted = `他在纸上写下“第1章 灵草”。\n\n${second}`;
    expect(parseChapterDraftText(`# 第1章 灵草\n\n${first}\n\n**第1章 灵草**\n\n${quoted}`)).toEqual({ title: "灵草", content: quoted });
    expect(parseChapterDraftText(`第1章 灵草\n\n他在纸上写下第1章 灵草\n\n${second}`)).toEqual({ title: "灵草", content: `他在纸上写下第1章 灵草\n\n${second}` });
  });

  it("returns the whole text as prose when the draft has no heading", () => {
    expect(parseChapterDraftText("他推开门。\n\n门外下着雨。")).toEqual({ content: "他推开门。\n\n门外下着雨。" });
    const quotedChapter = "他翻开旧稿。\n\n第3章 灵草\n\n这是她写的第一行。";
    expect(parseChapterDraftText(quotedChapter, 1)).toEqual({ content: quotedChapter });
    expect(parseChapterDraftText("   ")).toEqual({ content: "" });
  });

  it("prefers a complete version within the chapter bounds when a repeated draft stops early", () => {
    const complete = "他推开门，看见一屋子的人。".repeat(40);
    const fragment = "他站在门外。".repeat(35);
    const spec = { target: 520, countingMode: "zh_chars" as const, minChapterLength: 500, maxChapterLength: 600 };
    for (const boundary of ["\n\n", ""]) {
      expect(parseChapterDraftText(`第1章 来客\n\n${complete}${boundary}第1章 来客\n\n${fragment}`, 1, spec))
        .toEqual({ title: "来客", content: complete });
    }
  });
});
