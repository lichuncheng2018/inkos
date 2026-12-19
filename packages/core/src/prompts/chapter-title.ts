/** Keep dedicated title sections together, but only take relevant lines from general rules. */
export function chapterNamingNotes(text: string): string[] {
  const naming = /章名|章节名|章节标题|章标题/u;
  return text.split(/(?=^ {0,3}#{1,6}[ \t]+)/mu).flatMap(section => {
    const lines = section.split(/\r?\n/u);
    const first = lines[0] ?? "";
    if (/^ {0,3}#{1,6}[ \t]+/u.test(first) && naming.test(first)) return [section.trim()];
    return lines.filter(line => naming.test(line));
  });
}

export function chapterTitleGuidance(language: "zh" | "en" = "zh"): string {
  return language === "en"
    ? `## Chapter titles
Use any chapter title the author explicitly chose verbatim, and follow the author's chosen naming style. Treat outline working titles as suggestions.
Choose the strongest concrete hook actually developed in this chapter: a valuable discovery, a clash of interests, an unexpected choice, or a visible gain. Use an information gap where it fits: the reader sees a value or danger before a character does; the reader and protagonist know something an opponent has misjudged; or an observable contradiction raises a question about its cause. Choose the one that fits the events; do not force every chapter into the same pattern.
Show enough of the situation and stakes to make the reader anticipate a discovery, a response or a payoff. The established premise, core advantage and already public facts may be named directly; preserve the decisive hidden identity, explanation or reversal for the prose. Empty teases such as "It was him!" cannot replace a concrete hook, and a title must not require the narrator to conceal what the viewpoint character plainly knows.
Keep the title clear and economical. Read it on its own in the table of contents: if the point of interest is unclear or it could fit almost any chapter, choose something more specific. Promise only what this chapter actually advances or pays off, without borrowing a later chapter's climax or delaying this chapter's result to manufacture suspense.`
    : `## 章名
作者明确指定的章名原样使用，已定的命名风格照用。大纲里的暂名只作参考。
没有另定风格时，默认用网文章名。挑本章最让人想点开的一幕，试试人物对白、主角心里的吐槽，或把到手的好处和从前的难处摆在一起。轻松处让人会心一笑，紧张处就让人捏把汗，不硬凑笑话。
比如同是领工钱，写“头一回领薪水”不如“这一趟，抵我干三年！”；同是等人，门外一句“你怎么有我家的钥匙？”就有了悬念。学的是人物口气和反差，不照抄例句，也不为凑标题编情节。
可以用信息差引人追问，点出反常之处，把谜底和关键反转留给正文。爽点可以直说，不拿“惊天秘密”之类的空话吊胃口。只写本章确实推进或兑现的事，不借后章高潮，也不为标题拖延结果或藏起人物已知的事实。
放到目录里单独读一遍，像流水账或换哪章都成立，就换个更具体的说法。再和相邻章名连起来读，长短错开，短题也可以有力。别连续套用“别人……我……”或每章都用问号、叹号。`;
}
