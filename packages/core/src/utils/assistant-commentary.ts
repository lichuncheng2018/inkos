/**
 * A model asked for prose sometimes opens with a remark about the job itself
 * ("我会按本书文风修订这一场。", "Here is the revised passage:"), on a line of
 * its own or glued to the front of the first sentence. The remark is not part
 * of the manuscript, and a reply bound to a whole passage would carry it in.
 */
const COMMENTARY: ReadonlyArray<RegExp> = [
  /^(?:好的|好，|收到|明白)[^\n]{0,40}(?:修订|改写|重写|润色|如下|以下|正文)/u,
  /^(?:以下|下面)(?:是|为)[^\n]{0,40}(?:修订|改写|重写|润色|替换|正文|版本)/u,
  /^(?:我会|我将|我先|我来|我已|我按|我把|我这就)[^\n]*(?:修订|改写|润色|文风|审稿|交稿|替换范围|修改范围|原文范围|整章|整场|本章)/u,
  /^(?:先|现在)(?:读取|通读|选定)[^\n]*(?:原文|范围|整章|整场)/u,
  /^(?:这次|本次|此次)(?:修改|修订|改写|重写)/u,
  /^(?:sure|okay|ok|certainly|of course)\b[^\n]*\b(?:revis\w*|rewr\w*|replac\w*|edit\w*)\b/iu,
  /^(?:here(?:'s| is| are)|below is)\b[^\n]*\b(?:revised|rewritten|rewrite|replacement|edited)\b/iu,
  /^i(?:'ll| will| have|'ve)\s+(?:now\s+)?(?:revised?|rewrit\w+|edit(?:ed)?|replaced?|polish(?:ed)?)\b[^\n]*\b(?:passages?|chapter|draft|text|prose|scene)\b/iu,
  /^let me\s+(?:revise|rewrite|edit|polish)\b/iu,
];
/** Where a sentence ends: terminal punctuation, a colon that introduces what follows, or the line. */
const SENTENCE_END = /[。！？!?]+|[.:：](?=\s|$)|\n/u;
const MAX_STRIPPED = 8;

/** Whether one sentence is the model talking about the writing task rather than telling the story. */
export function isAssistantCommentary(sentence: string): boolean {
  const text = sentence.trim().replace(/^[*#>\s]+/u, "");
  return text.length > 0 && COMMENTARY.some((pattern) => pattern.test(text));
}

/** Drop the leading sentences that talk about the task and stop at the first sentence of prose. */
export function stripLeadingAssistantCommentary(text: string): string {
  let rest = text;
  for (let stripped = 0; stripped < MAX_STRIPPED; stripped += 1) {
    const body = rest.replace(/^\s+/u, "");
    const end = SENTENCE_END.exec(body);
    const sentence = end ? body.slice(0, end.index + end[0].length) : body;
    if (!isAssistantCommentary(sentence)) return stripped === 0 ? text : body;
    rest = body.slice(sentence.length);
  }
  return rest.replace(/^\s+/u, "");
}
