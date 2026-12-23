/** Project legacy foundation text into production without deleting its archived source. */
export function productionAuthority(text: string): string {
  return text
    .replace(/(^|[。；;\n])(?:本次|本轮)(?:只初始化书籍及创作底稿[，,])?不写新章(?=[。；;\n]|$)。?/gmu,
      (_clause, boundary: string) => /^[；;]/u.test(boundary) ? "。" : boundary)
    // Old foundation jobs sometimes save this setup-only instruction beside permanent rules.
    .replace(/(^|[。.!！？；;，,\r\n][ \t]*)(?:(?:只|仅)(?:创建|建立|生成|建|做)(?:作品)?基础[，,][ \t]*|(?:本次|本轮))(?:先)?不(?:生成|撰写|试写|写)(?:黄金[ \t]*(?:\d+|[一二三四五六七八九十百]+)[ \t]*(?:字|字符)(?:或(?:任何)?(?:小说)?正文)?|(?:任何)?(?:小说)?正文)?(?=[。！？；;\r\n]|$)([。！？]?)/gmu,
      (_clause, boundary: string, period: string) => /^[；;，,]/u.test(boundary) ? period : boundary)
    .replace(/(^|[.;\r\n][ \t]*)Do not (?:generate|write|draft) [^.;\r\n]+ (?:during|in) (?:this|the) (?:setup|foundation stage)(?:\.|(?=[;\r\n]|$))/gimu, "$1");
}
