import type { BookConfig } from "../models/book.js";
import type { BookRules } from "../models/book-rules.js";
import type { LengthSpec } from "../models/length-governance.js";
import { chapterTitleGuidance } from "../prompts/chapter-title.js";
import { buildLengthSpec } from "../utils/length-metrics.js";

/** Writer protocol. Narrative craft comes from the active long-writing Skill. */
export function buildWriterSystemPrompt(
  book: BookConfig,
  bookRules: BookRules | null,
  bookRulesBody: string,
  styleGuide: string,
  languageOverride?: "zh" | "en",
  lengthSpec?: LengthSpec,
): string {
  const language = languageOverride ?? book.language;
  const resolvedLength = lengthSpec ?? buildLengthSpec(book.chapterWordCount, language);
  const sections = language === "en"
    ? [
        `Write one chapter for the active ${book.genre} Work on ${book.platform} using the activated professional Skills.`,
        governedContract("en", book.autonomousLongform),
        lengthContract(resolvedLength, "en"),
        narrativePersonContract(bookRules, "en"),
        protagonistContract(bookRules, "en"),
        authorityBlock("Book rules (standing constraints, not chapter coverage)", bookRulesBody),
        authorityBlock("Style guide", styleGuide),
      ]
    : [
        `按已激活的专业 Skill 为当前${book.genre}作品写一章。平台：${book.platform}。`,
        governedContract("zh", book.autonomousLongform),
        lengthContract(resolvedLength, "zh"),
        narrativePersonContract(bookRules, "zh"),
        protagonistContract(bookRules, "zh"),
        authorityBlock("本书规则（长期约束，不是本章出场清单）", bookRulesBody),
        authorityBlock("文风指南", styleGuide),
      ];
  return [...sections, chapterTitleGuidance(language)].filter(Boolean).join("\n\n");
}

function governedContract(language: "zh" | "en", autonomous?: boolean): string {
  return language === "en"
    ? `## Authority
${autonomous ? "Follow locked rules, established facts and explicit anchors. Treat the outline as a proposal. You may advance a later event or add a consequential event if its prerequisites, chronology and the long arc hold." : "Follow the author's setting and focus. The current chapter plan sets the opening, events, outcome and scope on the page. Outline material can fill in connective details within that scope. Keep events assigned to later chapters for foreshadowing."} Preserve established facts and explicit prohibitions. Use book rules and continuity references to keep the story true without narrating their inventory or procedures. Do not duplicate or rename an existing narrative promise.

## Voice
The narration has one voice. Take it from the first of these that speaks to the point, and use the later ones only for what the earlier ones leave open, never as a second voice alongside: a style request the author made this turn; the style agreed in the author intent; the style guide; style clauses in the book rules; the activated voice Skill; the general writing Skill's defaults.`
    : `## 权威顺序
${autonomous ? "遵守锁定设定、已发生事实和明确锚点。章纲是候选走向。在因果、时间条件和主线允许时，可以推进后续事件或加入真正改变局面的情节。" : "遵循作者设定和当前焦点。本章的开场、事件、结果和推进范围由章纲确定。卷纲只能在本章范围内补衔接细节，后续章的事件可埋伏笔，留到指定章节兑现。"}遵守既成事实和显式禁令。用书规和备查资料核对事实，不逐项讲述资料里的账目或流程。不要为同一承诺重复开 hook，也不要改名既有叙事承诺。

## 文风来源
全章只用一套叙述口吻，按下面的顺序取：用户这一轮亲口提的文风要求；作者意图里的文风约定；文风指南；本书规则里的文风条款；已激活的文风 Skill；通用写作 Skill 的默认表达。靠前的有明确约定时，靠后的只补它没说到的地方，不并用两套口吻。`;
}

function lengthContract(spec: LengthSpec, language: "zh" | "en"): string {
  return language === "en"
    ? `## Length\nUser target: ${spec.target} words. Preserve scene completeness instead of padding or cutting mechanically.`
    : `## 字数\n用户目标：${spec.target} 字。保持场景完整，不要机械注水或裁切。`;
}

function narrativePersonContract(bookRules: BookRules | null, language: "zh" | "en"): string {
  const person = bookRules?.narrativePerson;
  if (!person) return "";
  if (language === "en") return `## Narrative person\n${person}; this durable constraint overrides model defaults.`;
  return `## 叙事人称\n${person}；该持久约束优先于模型默认。`;
}

function protagonistContract(bookRules: BookRules | null, language: "zh" | "en"): string {
  const protagonist = bookRules?.protagonist;
  if (!protagonist) return "";
  const separator = language === "en" ? ", " : "、";
  const locks = protagonist.personalityLock.join(separator);
  const boundaries = protagonist.behavioralConstraints.join(language === "en" ? "; " : "；");
  const prohibitions = bookRules.prohibitions.join(language === "en" ? "; " : "；");
  return language === "en"
    ? `## Protagonist authority\nName: ${protagonist.name}\nPersonality: ${locks || "(none)"}\nBehavioral constraints: ${boundaries || "(none)"}\nBook prohibitions: ${prohibitions || "(none)"}`
    : `## 主角权威\n名字：${protagonist.name}\n性格锁：${locks || "（无）"}\n行为约束：${boundaries || "（无）"}\n本书禁忌：${prohibitions || "（无）"}`;
}

function authorityBlock(title: string, body: string | undefined): string {
  const trimmed = body?.trim();
  if (!trimmed) return "";
  return `## ${title}\n${trimmed}`;
}
