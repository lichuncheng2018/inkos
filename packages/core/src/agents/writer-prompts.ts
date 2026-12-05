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
  scope: "chapter" | "opening" = "chapter",
): string {
  const language = languageOverride ?? book.language;
  const resolvedLength = lengthSpec ?? buildLengthSpec(book.chapterWordCount, language);
  const title = book.title?.trim();
  const autonomous = scope === "chapter" && book.autonomousLongform;
  const sections = language === "en"
    ? [
        scope === "opening"
          ? `Write only the opening of chapter one of ${title ? `"${title}"` : "the active Work"}, a ${book.genre} serial for ${book.platform}.`
          : `Write one chapter of ${title ? `"${title}"` : "the active Work"}, a ${book.genre} serial for ${book.platform}.`,
        governedContract("en", autonomous, scope),
        proseContract("en"),
        lengthContract(resolvedLength, "en", scope),
        narrativePersonContract(bookRules, "en"),
        protagonistContract(bookRules, "en", scope),
        authorityBlock("Book rules (standing constraints, not chapter coverage)", bookRulesBody),
        authorityBlock("Style guide", styleGuide),
      ]
    : [
        scope === "opening"
          ? `为${title ? `《${title}》` : "当前作品"}写第一章开篇，题材为${book.genre}，发布于${book.platform}。`
          : `为${title ? `《${title}》` : "当前作品"}写一章${book.genre}正文，发布于${book.platform}。`,
        governedContract("zh", autonomous, scope),
        proseContract("zh"),
        lengthContract(resolvedLength, "zh", scope),
        narrativePersonContract(bookRules, "zh"),
        protagonistContract(bookRules, "zh", scope),
        authorityBlock("本书规则（长期约束，不是本章出场清单）", bookRulesBody),
        authorityBlock("文风指南", styleGuide),
      ];
  return [...sections, ...(scope === "chapter" ? [chapterTitleGuidance(language)] : [])].filter(Boolean).join("\n\n");
}

function proseContract(language: "zh" | "en"): string {
  return language === "en"
    ? `## Prose\nWrite readable, natural genre fiction in the Work's established voice. Let the viewpoint character's understanding, reactions and choices carry the story. Keep sentences easy to follow rather than compressed; make the pace brisk by moving past low-value routine, not by fragmenting prose.

Ground what a character knows, feels, decides, says and does in their immediate circumstances, available information, experience and relationships. Knowledge in the outline must reach the character through the story. Give shifts in attitude or emotion a readable cause, especially after a shock or sudden change in circumstances. Inheriting memories does not mean the character has adjusted to a new life. Let readers discover a gain or loss by what changes for this person and what they make of it. A practical concern, a familiar way of speaking or a moment of relief can give a quiet scene its weight. Use as much description, reflection or direct explanation as the moment needs. Once readers have understood the result and felt its effect, carry on or end there.`
    : `## 正文表达\n用本书已经确立的口吻写自然、好读的通俗小说。让视角人物当下的理解、反应和选择带着故事往前走。句子先写得顺畅易懂，不为压缩篇幅硬拆碎句；快节奏靠略过低价值的日常过程，不靠把所有句子越写越短。

人物知道什么、怎么想、说什么和怎么做，从他眼下的处境、已知信息、过去的经历和彼此的关系里来。人物不能提前知道章纲里的事。继承记忆不等于已经适应新的生活。人物的情绪和态度若有变化，让读者跟得上缘由。普通的动作和结果顺口写清就好，人物获得的好处落到日子里，交谈按各自的身份和熟悉程度来。真有话要说时，描写或感慨也可以写足。读者已经看懂结果、感受到影响，就往下走或收住。`;
}

function governedContract(language: "zh" | "en", autonomous: boolean | undefined, scope: "chapter" | "opening"): string {
  if (scope === "opening") {
    return language === "en"
      ? "Write the supplied scene in the author's voice. Keep its required events, immediate result and hard constraints. Let the viewpoint character's experience carry the turn; choose how to stage it and when the reader needs each fact. Stop at the scene's intended handoff."
      : "用作者指定的口吻写交接中的这一场。保留必写事件、当场结果和硬约束。让读者跟着视角人物经历局势变化，场面如何调度、何时需要交代哪条信息由你决定。写到交接指定的收笔处。";
  }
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

function lengthContract(spec: LengthSpec, language: "zh" | "en", scope: "chapter" | "opening"): string {
  if (scope === "opening") {
    return language === "en"
      ? "## Length\nWrite no more than 500 non-whitespace characters, including punctuation and any system panel. This is a ceiling, not a target. Output prose only: no title, heading, preamble or explanation."
      : "## 字数与格式\n正文最多500个非空白字符，包含标点和系统面板；500字是上限，不必写满。只输出正文，不要章名、标题、前言或说明。";
  }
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

function protagonistContract(bookRules: BookRules | null, language: "zh" | "en", scope: "chapter" | "opening"): string {
  const protagonist = bookRules?.protagonist;
  if (!protagonist) return "";
  const separator = language === "en" ? ", " : "、";
  const locks = protagonist.personalityLock.join(separator);
  const boundaries = protagonist.behavioralConstraints.join(language === "en" ? "; " : "；");
  const profile = language === "en"
    ? `## Protagonist authority\nName: ${protagonist.name}\nPersonality: ${locks || "(none)"}\nBehavioral constraints: ${boundaries || "(none)"}`
    : `## 主角权威\n名字：${protagonist.name}\n性格锁：${locks || "（无）"}\n行为约束：${boundaries || "（无）"}`;
  // Opening constraints come from the scene design. Legacy rule lists can include creation-only instructions.
  if (scope === "opening") return profile;
  const prohibitions = bookRules.prohibitions.join(language === "en" ? "; " : "；");
  return language === "en"
    ? `${profile}\nBook prohibitions: ${prohibitions || "(none)"}`
    : `${profile}\n本书禁忌：${prohibitions || "（无）"}`;
}

function authorityBlock(title: string, body: string | undefined): string {
  const trimmed = body?.trim();
  if (!trimmed) return "";
  return `## ${title}\n${trimmed}`;
}
