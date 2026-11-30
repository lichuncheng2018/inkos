export function chapterTitleGuidance(language: "zh" | "en" = "zh"): string {
  return language === "en"
    ? `## Chapter titles
Use any chapter title the author explicitly chose verbatim, and follow the author's chosen naming style. Treat outline working titles as suggestions.
Choose the strongest concrete hook actually developed in this chapter: a valuable discovery, a clash of interests, an unexpected choice, or a visible gain. Use an information gap where it fits: the reader sees a value or danger before a character does; the reader and protagonist know something an opponent has misjudged; or an observable contradiction raises a question about its cause. Choose the one that fits the events; do not force every chapter into the same pattern.
Show enough of the situation and stakes to make the reader anticipate a discovery, a response or a payoff. The established premise, core advantage and already public facts may be named directly; preserve the decisive hidden identity, explanation or reversal for the prose. Empty teases such as "It was him!" cannot replace a concrete hook, and a title must not require the narrator to conceal what the viewpoint character plainly knows.
Keep the title clear and economical. Read it on its own in the table of contents: if the point of interest is unclear or it could fit almost any chapter, choose something more specific. Promise only what this chapter actually advances or pays off, without borrowing a later chapter's climax or delaying this chapter's result to manufacture suspense.`
    : `## 章名
作者明确指定的章名原样使用，已定的命名风格照用。大纲里的暂名只作参考。
从本章实际展开的事件里挑最值得点开的具体看点：有价值的发现、利益冲突、意外选择或已经发生的获得。适合时用信息差建立期待：读者先看见人物尚未发现的价值或危险；读者与主角知道底牌，对手仍在误判；或一个反常事实让人追问缘由。按本章事件选合适的一种，不强套固定模板。
让标题露出足够的处境与利害，使读者期待发现、应对或兑现。核心设定、金手指卖点和已公开事实可以直说；决定性的隐藏身份、谜底和反转答案留给正文。不用“原来是他”“惊天秘密”等空话代替具体看点，也不要求正文故意隐瞒视角人物已经明白的事实。
章名清楚、精练，把它放到目录里单独读一遍：看不出有什么值得点开，或换到别章也成立，就选更具体的事。只承诺本章确实推进或兑现的内容，不借后章高潮做标题，也不为吊胃口拖延本章该有的成果。`;
}
