import { describe, expect, it } from "vitest";
import { getPlannerMemoSystemPrompt } from "../agents/planner-prompts.js";
import { buildWriterSystemPrompt } from "../agents/writer-prompts.js";
import type { BookConfig } from "../models/book.js";

const book = { title: "Test", genre: "fantasy", platform: "serial", language: "en", chapterWordCount: 1200 } as BookConfig;

describe("longform prompt boundaries", () => {
  it.each([true, false])("separates facts for verification from events in both languages (autonomous: %s)", autonomous => {
    const zh = getPlannerMemoSystemPrompt("zh", autonomous);
    const en = getPlannerMemoSystemPrompt("en", autonomous);
    expect(zh).toMatch(/备注.{0,15}必写情节/);
    expect(zh).toContain("示例只说明格式");
    expect(en).toContain("Notes are for checking facts");
    expect(en).toContain("Examples show format only");
    expect(en).toContain("just to display it");
  });

  it.each([true, false])("keeps new information distinct from familiar facts (autonomous: %s)", autonomousLongform => {
    const zh = buildWriterSystemPrompt({ ...book, autonomousLongform }, null, "", "", "zh");
    const en = buildWriterSystemPrompt({ ...book, autonomousLongform }, null, "", "", "en");
    expect(getPlannerMemoSystemPrompt("zh", autonomousLongform)).toContain("他究竟在怀疑什么");
    expect(getPlannerMemoSystemPrompt("en", autonomousLongform)).toContain("what remains uncertain");
    expect(zh).toContain("读者第一次听说");
    expect(zh).toContain("认得是什么");
    expect(zh).toContain("章纲里的情绪词");
    expect(zh).not.toContain("先让读者有个参照知道它有多难得，再给人物自己的反应");
    expect(en).toContain("new to the reader");
  });

  it("keeps precise knowledge grounded and preserves the author's explicit requirements", () => {
    const zh = buildWriterSystemPrompt({ ...book, language: "zh" }, null, "", "", "zh");
    const en = buildWriterSystemPrompt(book, null, "", "", "en");
    expect(zh).toContain("需要精确信息时，按人物能用的渠道取得");
    expect(zh).toContain("作者指定要写的部分");
    expect(zh).toContain("不为展示而加戏");
    expect(en).toContain("the notes off the page");
    expect(en).toContain("what the author requires");
    expect(en).toContain("without inventing a demonstration");
  });
});
