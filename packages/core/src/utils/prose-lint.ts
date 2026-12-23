import type { Observation } from "../models/observation.js";
import { isNegativeConstraint } from "./narrative-control.js";

/**
 * What can be measured about a finished Chinese chapter without a model: the
 * stock phrases and sentence moulds that read as machine-written, and the
 * shape of the chapter (who speaks, how long the paragraphs run, how much of
 * it happens inside one body). A prompt that lists such patterns tends to get
 * their near neighbours back, so they are counted after the draft exists.
 * The ones a focused edit can fix become review issues for the chapter's own
 * repair loop (proseLintIssues); the rest are reported as observations.
 */
export interface ProseLintFinding {
  readonly rule: string;
  readonly summary: string;
  /** Exact excerpts of the chapter, in order of appearance. */
  readonly quotes: ReadonlyArray<string>;
}

interface Paragraph {
  readonly text: string;
  /** Someone speaks in it. */
  readonly spoken: boolean;
}

const MAX_QUOTES = 5;
/** Serial prose on a phone screen: published chapters in this form rarely pass sixty characters a paragraph. */
const LONG_PARAGRAPH = 80;
const VERY_LONG_PARAGRAPH = 150;

const SENTENCE = /[^。！？!?…\n]+[。！？!?…]*/g;
/** Someone speaks. “” is the author's default for dialogue; 【】 carries system prompts and panels, so it is not speech. */
const QUOTATION = /[“「"]/;
/** A complete spoken paragraph that never received its closing punctuation. */
const UNPUNCTUATED_DIALOGUE = /^(?:“[^“”]*[\p{L}\p{N}]\s*”|「[^「」]*[\p{L}\p{N}]\s*」)$/u;

export function isUnpunctuatedDialogue(text: string): boolean {
  return UNPUNCTUATED_DIALOGUE.test(text.trim());
}
/** The old panel mark: the author's system prompts and panels now go in 【】. */
const OLD_PANEL_MARK = /『/u;
/** A full stop inside narration or dialogue, excluding the punctuation closing a quote. */
const MID_FULL_STOP = /。\s*[^】』”」"’）)\s]/u;

const CONTRAST = /(?:不是|并非)[^，。！？!?；\n]{1,24}，?而是|不是[^，。！？!?；\n]{1,10}，是[^，。！？!?；\n]{1,14}/;
/** The same contrast broken over two sentences: a short denial, then the assertion as a line of its own. */
const DENIAL = /^(?:这|那|他|她|倒|也|可|但|并)?(?:不是|并非)[^，。！？!?；]{1,16}。$/;
const ASSERTION = /^(?:而)?是[^。！？!?]{1,30}[。！]$/;
const NEGATION_RUN = /没有[^，。！？!?；\n]{1,14}，(?:也|更)?没有[^，。！？!?；\n]{1,14}/;
const SAME_AS_BEFORE = /还是(?:这|那)[^，。！？!?\n]{1,6}，[^，。！？!?\n]{1,6}还是(?:这|那)/;

const STOCK_REACTION = new RegExp([
  "心跳(?:加速|加快|漏了一拍|如鼓)",
  "深吸(?:了)?一口气",
  "倒吸(?:了)?一口(?:凉|冷)气",
  "嘴角(?:露出|勾起|扬起|浮现|浮起|泛起)(?:了)?一(?:丝|抹)",
  "眼前一亮",
  "猛地睁开(?:了)?(?:眼|双眼|眼睛)",
  "愣住了",
  "强迫自己冷静",
  "眼中闪过一(?:丝|抹)(?:复杂|异色|讶异|惊讶|惊异|诧异|不易察觉)",
  "瞳孔(?:一缩|骤缩|微缩|猛地一缩)",
  "呼吸一滞",
  "指节(?:发白|泛白)",
  "喉结(?:滚动|上下滚动|动了动)",
  "心(?:中|头|里)(?:一凛|一沉|一紧|一震|五味杂陈)",
  "如释重负",
  "头痛欲裂",
].join("|"), "g");

const NARRATOR_VERDICT = new RegExp([
  "就这些了",
  "这就是(?:他|她)(?:的)?全部",
  "算得明明白白",
  "这下有盼头了",
  "一切都(?:不一样|变)了",
  "仅此而已",
].join("|"), "g");

const EMPTY_TRANSITION = /正想着[，,]|不知(?:不觉)?过了多久|时间一分一秒地?(?:过去|流逝)|天色(?:渐渐|慢慢)(?:暗|黑)了下来/g;

const PLANNING_REGISTER = /(?<![A-Za-z0-9])D\d{1,3}(?![A-Za-z0-9])|期初|期末|未发生|不登记|不推定|本章|章纲/g;

const CLOSING_FORMULA = /才刚刚开始|只是(?:个|一个)?开始|路还(?:很)?长|日子还长|拭目以待|新的篇章|暗流涌动|山雨欲来|风雨欲来/;

/** The narrator steps into a bystander to vouch for why they judge or agree: "这杂役看着……", "他想了想就通了，他本来就想……". */
const OBSERVER_VERDICT = /^这(?:杂役|小子|少年|年轻人|后生|家伙|弟子|丫头|师弟|师妹|师侄)/u;
const OBSERVER_REASONING = /想了想就(?:想)?(?:通|明白)了|(?:他|她)本来就(?:想|打算|有意)/u;
/** A choice explained like a memo: "……是他老被卡住的根由", "……关系到以后……". */
const CHOICE_RATIONALE = /的根由|的缘故|关系到(?:以后|将来|日后)|记得清清楚楚|之所以/u;
/** The narrator restates the mechanism instead of letting a result show it. */
const RULE_NARRATION = /(?:系统|面板|这东西)(?:只管|不管)|按(?:系统|面板|这东西)的规矩|才有资格进/u;
/** A last paragraph that puts the character to bed or settles the mood. */
const SETTLED_ENDING = /踏实|安稳|安心|心安|一夜无话|沉沉睡去|睡了过去|吹灯|熄灯/u;
/** Speech, and the system's 【】 text: neither is the narrator's own wording. */
const SPOKEN_SPAN = /【[^】]*】|“[^”]*”|「[^」]*」/gu;

const AMOUNT = /[零一二两三四五六七八九十百千万\d]+(?:块|枚|点|粒|文|颗|株|斤|担|桶|钱|两银)/g;
const TALLY = /还剩|剩下|余下|一共|合计|总共|共计|加起来|算下来|拢共|统共|结余|余额/;

const INNER_BODY = /丹田|经脉|气海|周天|灵气|灵力|真气|法力|气流|暖流|热流|气感/g;

export function lintChineseProse(content: string, approvedOpening?: string): ProseLintFinding[] {
  const paragraphs = splitParagraphs(content);
  if (paragraphs.length === 0) return [];
  const narration = paragraphs.filter((paragraph) => !paragraph.spoken);
  const sentences = paragraphs.flatMap((paragraph) => paragraph.text.match(SENTENCE) ?? []).map((sentence) => sentence.trim());
  const characters = paragraphs.reduce((sum, paragraph) => sum + paragraph.text.length, 0);
  const findings: ProseLintFinding[] = [];
  const add = (rule: string, quotes: ReadonlyArray<string>, summary: string): void => {
    findings.push({ rule, summary, quotes: quotes.slice(0, MAX_QUOTES) });
  };
  const count = (rule: string, found: ReadonlyArray<string> | Matches, summary: (found: number) => string, minimum = 1): void => {
    const quotes = "quotes" in found ? found.quotes : found;
    const hits = "hits" in found ? found.hits : found.length;
    if (hits >= minimum) add(rule, quotes, summary(hits));
  };

  count("contrast-negation", sentences.filter((sentence) => CONTRAST.test(sentence)),
    (found) => `“不是……而是……”式对照 ${found} 处。`, 2);
  count("split-contrast", sentences
    .map((sentence, index) => DENIAL.test(sentence) && ASSERTION.test(sentences[index + 1] ?? "") ? `${sentence}${sentences[index + 1]}` : "")
    .filter(Boolean),
  (found) => `“不是……。是……。”拆成两句的对照 ${found} 处。`, 2);
  count("negation-run", sentences.filter((sentence) => NEGATION_RUN.test(sentence)),
    (found) => `“没有……，没有……”式排比 ${found} 处。`, 2);
  count("parallel-repeat", sentences.filter((sentence) => SAME_AS_BEFORE.test(sentence)),
    (found) => `“……还是这……，……还是这……”式重复 ${found} 处。`);
  count("stock-reaction", matches(paragraphs, STOCK_REACTION),
    (found) => `现成的情绪套话 ${found} 处。`, 2);
  count("narrator-verdict", matches(narration, NARRATOR_VERDICT),
    (found) => `替读者下结论的复述句 ${found} 处。`);
  count("empty-transition", matches(narration, EMPTY_TRANSITION),
    (found) => `空过场 ${found} 处：时间过去了，没有带出变化。`);
  count("planning-register", matches(narration, PLANNING_REGISTER),
    (found) => `规划或账本用语进了正文 ${found} 处。`);
  count("ledger-recital", narration
    .filter((paragraph) => TALLY.test(paragraph.text) && (paragraph.text.match(AMOUNT)?.length ?? 0) >= 3)
    .map((paragraph) => paragraph.text),
  (found) => `整段报账的叙述 ${found} 段。同一笔账说一次就够。`);
  const told = sentences.map((sentence) => ({ sentence, told: sentence.replace(SPOKEN_SPAN, "") }));
  count("observer-verdict", told.filter(({ told }) => OBSERVER_VERDICT.test(told.trim()) || OBSERVER_REASONING.test(told)).map(({ sentence }) => sentence),
    (found) => `旁白替配角解释判断或动机 ${found} 处。`);
  count("choice-rationale", told.filter(({ told }) => CHOICE_RATIONALE.test(told)).map(({ sentence }) => sentence),
    (found) => `像写说明一样交代选择的理由 ${found} 处。`);
  count("rule-narration", told.filter(({ told }) => RULE_NARRATION.test(told)).map(({ sentence }) => sentence),
    (found) => `旁白复述金手指或规则 ${found} 处。`);

  const runs = repeatedOpenings(paragraphs);
  if (runs.length > 0) {
    add("repeated-opening", runs.map((run) => run.quote),
      `连续多段用同一个词起笔：${runs.map((run) => `“${run.opening}”连续 ${run.length} 段`).join("，")}。`);
  }

  const closing = paragraphs.slice(-2).filter((paragraph) => CLOSING_FORMULA.test(paragraph.text));
  if (closing.length > 0) add("closing-formula", closing.map((paragraph) => paragraph.text), "章末停在套话式的总结或展望上。");
  const last = paragraphs.at(-1)!;
  if (closing.length === 0 && !last.spoken && SETTLED_ENDING.test(last.text)) {
    add("settled-ending", [last.text], "章末落在睡下、心里踏实这类收束上。");
  }

  // 『』 nested inside a quotation is ordinary punctuation; only the narration's own 『』 is the old panel mark.
  const oldPanels = paragraphs.filter((paragraph) => OLD_PANEL_MARK.test(paragraph.text.replace(SPOKEN_SPAN, "")));
  if (oldPanels.length > 0) {
    add("panel-marks", oldPanels.map((paragraph) => paragraph.text),
      `系统提示或面板用了『』的 ${oldPanels.length} 段。作者文风里系统提示和面板用【】，对白用“”。`);
  }

  const unpunctuated = paragraphs.filter((paragraph) => isUnpunctuatedDialogue(paragraph.text)).map((paragraph) => paragraph.text);
  if (unpunctuated.length) {
    add("dialogue-ending", unpunctuated, `独立成段的完整对白缺句末标点 ${unpunctuated.length} 处。`);
  }

  // Keep every affected line for the repair pass. A sample would leave later lines out of scope.
  const opening = approvedOpening ? splitParagraphs(approvedOpening) : [];
  const protectedCount = opening.every(({ text }, index) => paragraphs[index]?.text === text) ? opening.length : 0;
  const stopped = paragraphs.slice(protectedCount).filter(({ text }) =>
    MID_FULL_STOP.test(text.replace(/【[^】]*】|『[^』]*』/gu, "【】")));
  if (stopped.length) {
    findings.push({
      rule: "mid-paragraph-stop",
      quotes: stopped.map(({ text }) => text),
      summary: `段落中间用句号断开的有 ${stopped.length} 段（占 ${percent(stopped.length / paragraphs.length)}）。`,
    });
  }

  // The chapter's shape. Only judged once there is enough text to have one.
  if (paragraphs.length < 20) return findings;

  const spokenShare = (paragraphs.length - narration.length) / paragraphs.length;
  const silence = longestNarrationRun(paragraphs);
  if (spokenShare < 0.15) {
    add("sparse-dialogue", [paragraphs[silence.start]!.text],
      `有人开口的段落只占 ${percent(spokenShare)}，最长连着 ${silence.length} 段没有对话。这一章主要靠叙述撑着，容易读成概述。`);
  }

  const inner = narration
    .map((paragraph) => ({ text: paragraph.text, hits: paragraph.text.match(INNER_BODY)?.length ?? 0 }))
    .filter((paragraph) => paragraph.hits > 0);
  const innerDensity = 1000 * inner.reduce((sum, paragraph) => sum + paragraph.hits, 0) / characters;
  if (innerDensity >= 4) {
    add("inner-sensation", [...inner].sort((left, right) => right.hits - left.hits).slice(0, 3).map((paragraph) => paragraph.text),
      `行功和体内感受的用词每千字 ${innerDensity.toFixed(1)} 处。修炼的过程交代用时和结果就够，篇幅留给人和事。`);
  }

  const long = paragraphs.filter((paragraph) => paragraph.text.length > LONG_PARAGRAPH);
  const longest = Math.max(0, ...long.map((paragraph) => paragraph.text.length));
  if (long.length / paragraphs.length >= 0.1 || longest > VERY_LONG_PARAGRAPH) {
    add("long-paragraph", long.map((paragraph) => paragraph.text),
      `超过 ${LONG_PARAGRAPH} 字的段落 ${long.length} 段（占 ${percent(long.length / paragraphs.length)}），最长 ${longest} 字。`);
  }

  const lengths = sentences.map((sentence) => sentence.length);
  if (lengths.length >= 40) {
    const mean = lengths.reduce((sum, length) => sum + length, 0) / lengths.length;
    const spread = Math.sqrt(lengths.reduce((sum, length) => sum + (length - mean) ** 2, 0) / lengths.length) / mean;
    if (spread < 0.5) {
      add("even-sentences", [],
        `句子长短很齐：平均 ${mean.toFixed(0)} 字，起伏小（离散系数 ${spread.toFixed(2)}）。长短句交替、对话里的短句能把节奏拉开。`);
    }
  }

  return findings;
}

/** Negated wording in the prose that repeats a negative note almost word for word. */
const ECHO_NEGATION = /不是|不能|不会|不用|不算|不再|没|未|并非|才/u;
const MIN_ECHO = 5;
const HAN = /\p{Script=Han}/u;

/**
 * A planner note that rules something out ("D4的药苗不是D1扶正的两株凝露草") is a
 * check for the writer. When the prose repeats it to the reader ("跟前天扶正的两株
 * 凝露草不是一回事"), the plan has leaked onto the page.
 */
export function lintNoteEcho(content: string, notes: string): ProseLintFinding | undefined {
  // A single note can contain both a public fact and a private restriction.
  const limits = notes.split(/[，,；;。！？\r\n]/u).filter(isNegativeConstraint);
  if (limits.length === 0) return undefined;
  const paragraphs = splitParagraphs(content);
  const body = paragraphs.map((paragraph) => paragraph.text).join("\n");
  const quotes: string[] = [];
  for (const sentence of paragraphs.flatMap((paragraph) => paragraph.text.match(SENTENCE) ?? []).map((item) => item.trim())) {
    if (!ECHO_NEGATION.test(sentence) || quotes.includes(sentence)) continue;
    const echoed = limits.some((limit) => {
      const shared = longestSharedHan(sentence, limit);
      // A phrase the chapter keeps using is a running fact, not the note's wording.
      return shared.length >= MIN_ECHO && body.split(shared).length - 1 <= 2;
    });
    if (echoed) quotes.push(sentence);
  }
  if (quotes.length === 0) return undefined;
  return { rule: "note-echo", summary: `章纲备注里的限制条件写进了正文 ${quotes.length} 处。`, quotes: quotes.slice(0, MAX_QUOTES) };
}

function longestSharedHan(left: string, right: string): string {
  let best = "";
  let previous = new Array<number>(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i += 1) {
    const current = new Array<number>(right.length + 1).fill(0);
    for (let j = 1; j <= right.length; j += 1) {
      if (left[i - 1] !== right[j - 1] || !HAN.test(left[i - 1]!)) continue;
      current[j] = previous[j - 1]! + 1;
      if (current[j]! > best.length) best = left.slice(i - current[j]!, i);
    }
    previous = current;
  }
  return best;
}

/** Review issues use this prefix so they route to the local prose repair, like the model's readability findings. */
export const PROSE_LINT_ISSUE_PREFIX = "prose-readability-lint-";

/**
 * The findings a focused repair can actually fix, with what the repair should do.
 * Shape measures (dialogue share, paragraph and sentence lengths) stay observations:
 * a local edit cannot change them without rewriting the chapter.
 */
const REPAIR_GUIDANCE: Readonly<Record<string, string>> = {
  "mid-paragraph-stop": "逐段按意思修，同一件事用逗号接，换话头就另起一段，段末才用句号。保留对白收尾的标点、问号、感叹号和系统原文。",
  "dialogue-ending": "只补引号内句末标点，按语气用句号、问号或感叹号。原话、说话人、打断和省略号不动。",
  "planning-register": "把日序编号、期初期末、本章这类规划用语换成人物在场景里会用的说法。",
  "ledger-recital": "进账、原有和合计逐项重报读起来像记账。只留读者看懂眼前这笔交易要用的那个数，其余不报。",
  "narrator-verdict": "把替读者下的结论换成人物当下的具体反应或下一步动作。",
  "closing-formula": "章尾停在前面最让人想看下去的那个具体念头或变化上，去掉套话式的总结或展望。",
  "settled-ending": "睡下、心里踏实把前面留下的期待收平了。章尾停在前面那个具体的念头、疑问或变化上，后面的收束句并进前文或去掉，不另造悬念。",
  "observer-verdict": "视角跟着主角，不替配角解释他为什么这么判断、为什么答应。配角的判断由他说出口的话、脸色或动作露出来，或者去掉这层解释让对话直接往下走。",
  "choice-rationale": "主角做选择时不要像写说明一样交代理由，改成他当下的念头，带上他自己的口气和在意的事，一两句就够。",
  "rule-narration": "规则由眼前的结果体现，不由旁白复述。改成人物看到的变化，或者他心里冒出的一句话。",
  "note-echo": "这些是写作时核对用的限制条件，读者不需要知道“不是什么、还不能什么、要等到哪天”。去掉这层否定说明，只写眼前实际发生的事。",
  "stock-reaction": "把现成的情绪套话换成这个人物此刻真实的想法或动作。",
};

function repairIssue(finding: ProseLintFinding, sourceId: string, targetHash?: string): Observation {
  return {
    code: `${PROSE_LINT_ISSUE_PREFIX}${finding.rule}`,
    summary: `${finding.summary}${REPAIR_GUIDANCE[finding.rule]}`,
    evidence: finding.quotes.map(excerpt),
    category: "quality",
    assessment: "issue",
    ...(targetHash ? { targetHash } : {}),
    sourceRefs: finding.quotes.map((quote) => ({ sourceId, quote })),
  };
}

/** Deterministic findings handed to the chapter's own repair loop as review issues. */
export function proseLintIssues(content: string, options: {
  readonly language: string;
  readonly sourceId: string;
  readonly targetHash?: string;
  readonly approvedOpening?: string;
  /** The memo's notes; a negative note echoed in the prose is reported as a leak. */
  readonly notes?: string;
}): Observation[] {
  if (!/^zh/i.test(options.language)) return [];
  const echo = options.notes ? lintNoteEcho(content, options.notes) : undefined;
  return [...lintChineseProse(content, options.approvedOpening), ...(echo ? [echo] : [])]
    .filter((finding) => REPAIR_GUIDANCE[finding.rule] && finding.quotes.length > 0)
    .map((finding) => repairIssue(finding, options.sourceId, options.targetHash));
}

export function proseLintObservations(
  content: string,
  language: string,
  sourceId?: string,
  /** Findings already raised as review issues are not reported a second time. */
  reported: ReadonlyArray<Observation> = [],
  options: { approvedOpening?: string; targetHash?: string } = {},
): Observation[] {
  if (!/^zh/i.test(language)) return [];
  const raised = new Set(reported.filter((item) => item.assessment === "issue").map((item) => item.code));
  return lintChineseProse(content, options.approvedOpening)
    .filter((finding) => !raised.has(`${PROSE_LINT_ISSUE_PREFIX}${finding.rule}`))
    .map((finding): Observation => {
      if (finding.rule === "mid-paragraph-stop" && sourceId && options.targetHash) {
        return repairIssue(finding, sourceId, options.targetHash);
      }
      return {
        code: `prose-lint/${finding.rule}`,
        summary: finding.summary,
        evidence: finding.quotes.map(excerpt),
        category: "quality",
        assessment: "observation",
        ...(sourceId && finding.quotes.length > 0
          ? { sourceRefs: finding.quotes.map((quote) => ({ sourceId, quote })) }
          : {}),
      };
    });
}

function splitParagraphs(content: string): Paragraph[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^#/.test(line) && !/^第[零一二三四五六七八九十百千\d]+章(?:\s|$)/.test(line))
    .map((text) => ({ text, spoken: QUOTATION.test(text) }));
}

interface Matches {
  /** The sentence around each match, once per sentence. */
  readonly quotes: ReadonlyArray<string>;
  /** Every occurrence; one sentence can stack several. */
  readonly hits: number;
}

function matches(paragraphs: ReadonlyArray<Paragraph>, pattern: RegExp): Matches {
  const quotes: string[] = [];
  let hits = 0;
  for (const paragraph of paragraphs) {
    for (const sentence of paragraph.text.match(SENTENCE) ?? []) {
      const found = sentence.match(pattern)?.length ?? 0;
      if (found === 0) continue;
      hits += found;
      quotes.push(sentence.trim());
    }
  }
  return { quotes, hits };
}

function longestNarrationRun(paragraphs: ReadonlyArray<Paragraph>): { start: number; length: number } {
  let best = { start: 0, length: 0 };
  let start = 0;
  for (let index = 0; index <= paragraphs.length; index += 1) {
    if (index < paragraphs.length && !paragraphs[index]!.spoken) continue;
    if (index - start > best.length) best = { start, length: index - start };
    start = index + 1;
  }
  return best;
}

function repeatedOpenings(paragraphs: ReadonlyArray<Paragraph>): Array<{ opening: string; length: number; quote: string }> {
  const runs: Array<{ opening: string; length: number; quote: string }> = [];
  let start = 0;
  for (let index = 1; index <= paragraphs.length; index += 1) {
    if (index < paragraphs.length && openingWord(paragraphs[index]!) === openingWord(paragraphs[start]!)) continue;
    const opening = openingWord(paragraphs[start]!);
    if (opening && index - start >= 4) runs.push({ opening, length: index - start, quote: paragraphs[start]!.text });
    start = index;
  }
  return runs;
}

function openingWord(paragraph: Paragraph): string | undefined {
  if (QUOTATION.test(paragraph.text[0] ?? "")) return undefined;
  if (/^[他她它]/.test(paragraph.text)) return paragraph.text[0];
  return /^[\u4e00-\u9fff]{2}/.exec(paragraph.text)?.[0];
}

function percent(share: number): string {
  return `${Math.round(share * 100)}%`;
}

function excerpt(quote: string): string {
  return quote.length > 80 ? `${quote.slice(0, 78)}……` : quote;
}
