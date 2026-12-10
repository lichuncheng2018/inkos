import { describe, expect, it } from "vitest";
import { isAssistantCommentary, stripLeadingAssistantCommentary } from "../utils/assistant-commentary.js";

describe("assistant commentary in a prose reply", () => {
  it("drops task remarks glued to the first sentence of the prose", () => {
    const leaked = "我会按长篇修订和本书文风处理这一场，重点让护院阵的花费通过主角亲自触发阵法落地，同时删去周天自转收益的重复对照。先读取并选定整场原文范围。这次修改涉及从D5黎明到D6收尾的完整因果链，我会把替换范围覆盖这一整场，保留系统提示、成长结果、交易金额和炼丹入门事实。第五天天还没亮，张椿承就在西墙根的小屋里醒了。\n\n意识里的面板准时刷新。";
    expect(stripLeadingAssistantCommentary(leaked)).toBe("第五天天还没亮，张椿承就在西墙根的小屋里醒了。\n\n意识里的面板准时刷新。");
  });

  it("drops a remark on its own line and keeps what follows untouched", () => {
    expect(stripLeadingAssistantCommentary("好的，重写如下。\n\n**【第1处】**\n老周把规矩说了个大概。")).toBe("**【第1处】**\n老周把规矩说了个大概。");
    expect(stripLeadingAssistantCommentary("以下是修订后的正文：\n门外有人敲门。")).toBe("门外有人敲门。");
    expect(stripLeadingAssistantCommentary("Here is the revised passage:\nMara opens the letter.")).toBe("Mara opens the letter.");
    expect(stripLeadingAssistantCommentary("I'll rewrite the passage in a plainer voice. Mara opens the letter.")).toBe("Mara opens the letter.");
  });

  it("leaves prose alone, including first-person prose and openings other code handles", () => {
    for (const prose of [
      "第五天天还没亮，张椿承就醒了。",
      "我会回来的。\n\n她没有回头。",
      "我把搜索范围缩小到三条街。",
      "好的，老板。他把钱收了。",
      "下面是万丈深渊。",
      "以下是第2章：\n\n第2章 灵草\n\n正文。",
      "Here is the chapter:\n\nChapter II The Letter\n\nMara opens it.",
      "好的，重新检查一遍。\n\n第2章 灵草\n\n正文。",
      "I have a draft of the letter in my pocket.",
      "   ",
    ]) expect(stripLeadingAssistantCommentary(prose)).toBe(prose);
  });

  it("returns nothing when the whole reply is a remark about the task", () => {
    expect(stripLeadingAssistantCommentary("我会按本书文风修订这一处。")).toBe("");
    expect(isAssistantCommentary("这次修改只动第三段。")).toBe(true);
    expect(isAssistantCommentary("他点了点头。")).toBe(false);
  });
});
