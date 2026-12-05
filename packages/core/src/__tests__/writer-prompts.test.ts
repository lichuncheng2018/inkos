import { describe, expect, it } from "vitest";
import type { BookConfig } from "../models/book.js";
import { buildWriterSystemPrompt } from "../agents/writer-prompts.js";

const book = {
  title: "山路来信",
  genre: "现实题材",
  platform: "番茄小说",
  language: "zh",
  chapterWordCount: 2000,
} as BookConfig;

describe("writer system prompt scope", () => {
  it("uses natural, readable prose guidance for chapter writing", () => {
    const prompt = buildWriterSystemPrompt(book, null, "", "", "zh");
    expect(prompt).toContain("用本书已经确立的口吻写自然、好读的通俗小说");
    expect(prompt).toContain("快节奏靠略过低价值的日常过程，不靠把所有句子越写越短");
    expect(prompt).toContain("人物不能提前知道章纲里的事");
    expect(prompt).toContain("继承记忆不等于已经适应新的生活");
    expect(prompt).toContain("人物的情绪和态度若有变化，让读者跟得上缘由");
    expect(prompt).toContain("真有话要说时，描写或感慨也可以写足");
    expect(prompt).toContain("## 章名");
  });

  it("keeps author samples in the activated voice Skill instead of duplicating them in the base prompt", () => {
    const prompt = buildWriterSystemPrompt(book, null, "", "", "zh");
    expect(prompt).not.toContain("作者认可的一段旧稿修订");
    expect(prompt).not.toContain("青木诀还在运转");
    const withGuide = buildWriterSystemPrompt(book, null, "", "全书由主人公二十年后口述。", "zh");
    expect(withGuide).toContain("全书由主人公二十年后口述。");
  });

  it("writes only the first-chapter opening under a 500-character ceiling", () => {
    const prompt = buildWriterSystemPrompt(book, null, "", "", "zh", undefined, "opening");
    expect(prompt).toContain("写第一章开篇");
    expect(prompt).toContain("最多500个非空白字符，包含标点和系统面板");
    expect(prompt).toContain("只输出正文，不要章名、标题、前言或说明");
    expect(prompt).not.toContain("青木诀还在运转");
    expect(prompt).not.toContain("## 章名");
  });

  it("keeps the full-chapter contract by default and has an equivalent English opening contract", () => {
    const fullChapter = buildWriterSystemPrompt(book, null, "", "", "zh");
    expect(fullChapter).toContain("用户目标：2000 字");

    const opening = buildWriterSystemPrompt({ ...book, language: "en" }, null, "", "", "en", undefined, "opening");
    expect(opening).toContain("Write only the opening of chapter one");
    expect(opening).toContain("500 non-whitespace characters, including punctuation and any system panel");
    expect(opening).toContain("no title, heading, preamble or explanation");
    expect(opening).toContain("Inheriting memories does not mean the character has adjusted to a new life");
    expect(opening).not.toContain("## Chapter titles");
  });
});
