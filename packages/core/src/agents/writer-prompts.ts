import { proseFocus } from "./story-focus.js";
import type { BookConfig } from "../models/book.js";
import type { BookRules } from "../models/book-rules.js";
import type { LengthSpec } from "../models/length-governance.js";
import { chapterTitleGuidance } from "../prompts/chapter-title.js";
import { buildLengthSpec } from "../utils/length-metrics.js";
import { longformPromptContract } from "./longform-prompt-contract.js";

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
  const title = book.title?.trim();
  const autonomous = book.autonomousLongform;
  const sections = language === "en"
    ? [
        `Write one chapter of ${title ? `"${title}"` : "the active Work"}, a ${book.genre} serial for ${book.platform}.`,
        longformPromptContract("writer", "en"),
        governedContract("en", autonomous),
        proseContract("en"),
        lengthContract(resolvedLength, "en"),
        narrativePersonContract(bookRules, "en"),
        protagonistContract(bookRules, "en"),
        authorityBlock("Book rules (standing constraints, not chapter coverage)", bookRulesBody),
        authorityBlock("Style guide", styleGuide),
      ]
    : [
        `为${title ? `《${title}》` : "当前作品"}写一章${book.genre}正文，发布于${book.platform}。这一章写完要能直接投稿：读者在手机上一章接一章地追，图的是这个题材许诺的那份过瘾和代入。开头几行就有事，本章最要紧的那一下给足篇幅，让读者从人物自己的反应和熟悉的日常里看出这事有多难得，有人在场的事写成有来有回的戏，章末停在让人想点下一章的地方。`,
        longformPromptContract("writer", "zh"),
        governedContract("zh", autonomous),
        proseContract("zh"),
        lengthContract(resolvedLength, "zh"),
        narrativePersonContract(bookRules, "zh"),
        protagonistContract(bookRules, "zh"),
        creativePriorityContract("zh"),
        authorityBlock("本书规则（长期约束，不是本章出场清单）", bookRulesBody),
        authorityBlock("文风指南", styleGuide),
      ];
  return [...sections, proseFocus(language === "en"), chapterTitleGuidance(language)].filter(Boolean).join("\n\n");
}

function proseContract(language: "zh" | "en"): string {
  return language === "en"
    ? `## Prose\nWrite readable, natural genre fiction in the Work's established voice. Let the viewpoint character's understanding, reactions and choices carry the story. Keep sentences easy to follow rather than compressed; make the pace brisk by moving past low-value routine, not by fragmenting prose.

Ground what a character knows, feels, decides, says and does in their immediate circumstances, available information, experience and relationships. Knowledge in the outline must reach the character through the story. Give shifts in attitude or emotion a readable cause, especially after a shock or sudden change in circumstances. Inheriting memories does not mean the character has adjusted to a new life. Let readers discover a gain or loss by what changes for this person and what they make of it. A practical concern, a familiar way of speaking or a moment of relief can give a quiet scene its weight. Use as much description, reflection or direct explanation as the moment needs. Once readers have understood the result and felt its effect, carry on or end there.

You are writing fiction, not turning a chapter plan, system log or transaction ledger into natural language. The character needs their own reactions, wants, moods and lived texture, and the reader should go through this chapter with them rather than watch a task get executed. Key causality has to hold, but no decision needs a paragraph proving it correct; check the figures and rules in the notes off the page. Show only what changes the choice or stakes, or what the author requires. Examples illustrate form, not new facts. Use a core ability when it naturally matters, without inventing a demonstration. Emotion may sit in a thought, a line of dialogue or the narration itself; it does not have to be carried by action, and not every paragraph needs it. Do not manufacture emotion with exclamation marks, filler particles or extra interior monologue.

At a turning point in a conversation, follow what the listener actually heard. Their reply comes from what they want, how they feel and what they would tell this person. A joke, a dodge or a misunderstanding can make sense. Let the reader see why. Keep ordinary replies simple. Give speakers individual concerns instead of stock catchphrases or lines that explain the plan. A thought needs something behind it: if the text has not established what a thing is worth to this person, do not have them suddenly mourn it, calculate it or rejoice over it.`
    : `## 正文表达\n按下面「文风来源」取定的口吻写好读的连载网文。前文章节用来接事实、人物关系和各人说话的样子；前文哪里写平了、写成了流水账，这一章不跟着平。让视角人物当下的理解、反应和选择带着故事往前走。句子先写得顺畅易懂，不为压缩篇幅硬拆碎句；快节奏靠略过低价值的日常过程，不靠把所有句子越写越短。

章纲定的是事实，除指定原文和专名外，按人物平常会说的话重新讲。普通东西怎么叫，手上在做什么，就怎么写，别硬凑简称。时间先核准，再说清还有几天、哪天早上或晚上，不用读者换算，也别改了期限。想到过去时，从他眼下最在意的事写起，别把身世按先后复述一遍来证明他过得苦。同一段中间用逗号，陈述到段末才用句号，换话头就另起一段。

不看章纲也要读得懂。几个人或几件东西接连出现时，说清谁动了什么，哪儿卡住了，改了哪一步才管用。读者得倒回去猜“他”“这块”指谁，就换回名字。动作多时省去重复步骤，别省掉让结果成立的那一步。

叙述从对话转到做事、跨天或获得新本事时，仍跟着同一个人的眼光和口气。写他原来想做什么、这回哪里不同，别忽然换成操作说明或进度播报。规则要求的记录照实核对，正文写足影响选择的条件和后果。交稿前读一遍对白，确认说话人清楚，完整对白的句末标点按语气放在引号内，作者或作品明确另有约定时从其约定。

人物知道什么、怎么想、说什么和怎么做，从他眼下的处境、已知信息、过去的经历和彼此的关系里来。人物不能提前知道章纲里的事。继承记忆不等于已经适应新的生活。人物的情绪和态度若有变化，让读者跟得上缘由。普通的动作和结果顺口写清就好，人物获得的好处落到日子里，交谈按各自的身份和熟悉程度来。真有话要说时，描写或感慨也可以写足。读者已经看懂结果、感受到影响，就往下走或收住。

你在写小说，不是把章策、系统记录和交易账本转成自然语言。人物要有自己的反应、欲望、心情和生活感，读者要能跟着他经历这一章，而不是看他一路把任务执行完。关键因果要成立，但不必为每个决定写一段证明它正确；账目和规则在幕后核对，正文只留影响选择、看懂利害或作者指定要写的部分。人物记得一件事，未必记得每个细节。需要精确信息时，按人物能用的渠道取得。核心能力用在能改变选择的地方，不为展示而加戏。示例只学写法，不添作本书事实。情绪可以直接写进念头、台词或叙述里，不必都靠动作间接表现。最要紧的变化发生后，先想他眼前还顾得上什么。危险还没过去，先让他应付眼前的事。等他有空回过味来，原来舍不得、做不到的事，现在他会怎么打算？从已经写过的难处、习惯或关系里取材，不编一段往事来证明他有多激动。行动已经让人看出分量，就不再补一套愣神、确认、感叹。自己的乐、吐槽和小算盘照常留，笑点跟着人的性子和处境走，不必每场都抖包袱。

一场戏里要交代好几件事时，不要让一个人一口气全说完。章纲里的交付项不是台词。想想换个人来谈，他还会这么说吗？对话到了转折处，回头听听上一句，对方实际听到了什么？他眼下最惦记什么，心情如何，跟面前这个人肯说到哪一步？一个人随口说的话可以点醒另一个人，说话的人自己得有理由开这个口。听岔、打趣、故意岔开都行，让人从前后文听出缘由。熟人间的省略和普通问价报数照留，写出各人的分寸，不靠固定口头禅。念头要有依据：前面没交代过这东西对他意味着什么，就别让他突然为此心疼、算计或高兴。`;
}

function creativePriorityContract(language: "zh" | "en"): string {
  return language === "en"
    ? `## Scene priority
Keep the chapter's first promise visible. When a viewpoint character already has a concept or common knowledge from the Work, let them recognize it before testing what it can do. Do not turn an established idea into a mystery just because it appears for the first time on the page. The outline may contain events the character does not know yet, but it does not erase the character's established background knowledge. After the first clear result, give the character the reaction and immediate choice that result naturally causes, then move on.`
    : `## 场景优先级
先兑现本章开头许下的那件事。视角人物如果已经知道某个概念，第一次在正文里出现时，让他先认出来，再判断它能不能用，不要因为读者第一次看见，就把人物也写成第一次听说。章纲里尚未发生的事，人物不能提前知道；作品已经交代过的背景常识，不能被当成未知。第一个结果落下来后，接住人物自然会有的反应和眼前的选择，再往下写。

章策和备注中写明的数量、单复数、对象身份、库存和成功结果是硬事实。正文不得把一件物品擅自拆成两件，也不得把明确成功的动作改成失败后再试，除非章策明确安排了失败。备注里的汇率、年收入、累计账目和核算数字用于校验，不是自动进入正文的台词或旁白。只有本章明确要求读者看到的数字，才写出它对人物眼前选择的作用。`;
}

function governedContract(language: "zh" | "en", autonomous: boolean | undefined): string {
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
  const profile = language === "en"
    ? `## Protagonist authority\nName: ${protagonist.name}\nPersonality: ${locks || "(none)"}\nBehavioral constraints: ${boundaries || "(none)"}`
    : `## 主角权威\n名字：${protagonist.name}\n性格锁：${locks || "（无）"}\n行为约束：${boundaries || "（无）"}`;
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
