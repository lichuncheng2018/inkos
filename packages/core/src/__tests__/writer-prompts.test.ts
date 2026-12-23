import { describe, expect, it } from "vitest";
import type { BookConfig } from "../models/book.js";
import { buildWriterSystemPrompt } from "../agents/writer-prompts.js";
import { buildShortFictionWriterSystemPrompt } from "../prompts/short-fiction.js";

const book = {
  title: "山路来信",
  genre: "现实题材",
  platform: "番茄小说",
  language: "zh",
  chapterWordCount: 2000,
} as BookConfig;

describe("writer system prompt scope", () => {
  it("defaults Chinese serials and short fiction to varied web-fiction titles without overriding author choices", () => {
    for (const prompt of [buildWriterSystemPrompt(book, null, "", ""), buildShortFictionWriterSystemPrompt("zh")]) {
      expect(prompt).toContain("作者明确指定的章名原样使用");
      expect(prompt).toContain("默认用网文章名");
      expect(prompt).toContain("人物对白");
      expect(prompt).toContain("长短错开");
      expect(prompt).toContain("不借后章高潮");
    }
    expect(buildShortFictionWriterSystemPrompt("en")).not.toContain("默认用网文章名");
  });

  it("uses natural, readable prose guidance for chapter writing", () => {
    const prompt = buildWriterSystemPrompt(book, null, "", "", "zh");
    expect(prompt).toContain("按下面「文风来源」取定的口吻写好读的连载网文");
    expect(prompt).toContain("这一章不跟着平");
    expect(prompt).toContain("章末停在让人想点下一章的地方");
    expect(prompt).not.toContain("一个有画面的出生记忆");
    expect(prompt).toContain("不要为了笑点临时发明旧交情或交易");
    expect(prompt).toContain("重要结果讲清一次就往下走");
    expect(prompt).toContain("不要让人物揉眼睛、反复确认眼前提示是否还在");
    expect(prompt).toContain("从人物自己的反应和熟悉的日常里看出这事有多难得");
    // The base prompt serves every genre: no wording tied to one book or one kind of story.
    expect(prompt).not.toMatch(/图的是爽|这类书|灵石|修仙|苟/u);
    expect(prompt).not.toContain("不要靠加感叹号、语气词或心理描写字数来制造情绪");
    expect(prompt).toContain("快节奏靠略过低价值的日常过程，不靠把所有句子越写越短");
    expect(prompt).toContain("人物不能提前知道章纲里的事");
    expect(prompt).toContain("对方实际听到了什么");
    expect(prompt).toContain("不靠固定口头禅");
    expect(prompt).toContain("谁动了什么");
    expect(prompt).toContain("章纲定的是事实");
    expect(prompt).toContain("不用读者换算");
    expect(prompt).toContain("换话头就另起一段");
    expect(prompt).toContain("操作说明");
    expect(prompt).toContain("句末标点");
    expect(prompt).toContain("继承记忆不等于已经适应新的生活");
    expect(prompt).toContain("人物的情绪和态度若有变化，让读者跟得上缘由");
    expect(prompt).toContain("真有话要说时，描写或感慨也可以写足");
    expect(prompt).toContain("生活场景、人物心里话、普通动作和买卖往来，优先用今天仍会自然说出口的词");
    expect(prompt).toContain("不要把所有玄幻词都强行改成现代口语");
    expect(prompt).toContain("## 章名");
  });

  it("grounds reactions and humor in the scene without prescribing a routine", () => {
    const prompt = buildWriterSystemPrompt({ ...book, autonomousLongform: true }, null, "", "", "zh");
    expect(prompt).toContain("危险还没过去");
    expect(prompt).toContain("原来舍不得、做不到的事");
    expect(prompt).toContain("不编一段往事");
    expect(prompt).toContain("不必每场都抖包袱");
    expect(prompt).toContain("换个人来谈");
  });

  it("keeps author samples in the activated voice Skill instead of duplicating them in the base prompt", () => {
    const prompt = buildWriterSystemPrompt(book, null, "", "", "zh");
    expect(prompt).not.toContain("作者认可的一段旧稿修订");
    expect(prompt).not.toContain("青木诀还在运转");
    const withGuide = buildWriterSystemPrompt(book, null, "", "全书由主人公二十年后口述。", "zh");
    expect(withGuide).toContain("全书由主人公二十年后口述。");
  });

  it("keeps the full-chapter contract with no separate opening fragment contract", () => {
    const fullChapter = buildWriterSystemPrompt(book, null, "", "", "zh");
    expect(fullChapter).toContain("用户目标：2000 字");
    expect(fullChapter).not.toContain("最多500个非空白字符");
    expect(fullChapter).not.toContain("写第一章开篇");
    expect(fullChapter).not.toContain("只输出正文，不要章名、标题、前言或说明");

    const english = buildWriterSystemPrompt({ ...book, language: "en" }, null, "", "", "en");
    expect(english).not.toContain("Write only the opening of chapter one");
    expect(english).not.toContain("500 non-whitespace characters");
    expect(english).toContain("Inheriting memories does not mean the character has adjusted to a new life");
    expect(english).toContain("## Chapter titles");
  });
});
