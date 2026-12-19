import { isAuthorDeadlineNote } from "./narrative-control.js";

/**
 * The writer turns each memo beat into roughly one paragraph, so a memo whose
 * beats are long, procedure-laden sentences comes back as a report. This check
 * finds that shape so the planner can be asked once to plan the scenes around
 * people instead.
 */
export interface MemoDensityReport {
  readonly beats: number;
  readonly averageBeatLength: number;
  readonly longBeats: ReadonlyArray<string>;
  readonly paperwork: ReadonlyArray<readonly [term: string, count: number]>;
  readonly noteCount: number;
  readonly longNotes: number;
  /** No notes section, or a heading with nothing under it. The facts then sit in the beats. */
  readonly notesMissing: boolean;
  /** A word-by-word schedule, such as "50字魂穿、100字遇袭", tells the writer to pad. */
  readonly pacingSchedule: boolean;
  readonly dense: boolean;
}

const ZH_PAPERWORK = /核验|核查|核实|核准|审批|批复|备案|报备|受理|凭证|票据|回执|签收|签字|盖章|公章|手续|流程|原件|复印件|登记|对账|台账|审计|合规|条款|表决|决议|章程|申报|账目|账户/g;
const EN_PAPERWORK = /\b(?:verif\w*|approv\w*|filings?|receipts?|signatures?|stamp(?:ed|s)?|paperwork|procedur\w*|audit\w*|complian\w*|clauses?|ledgers?|invoices?|registr\w*|votes?|voted|resolutions?|bylaws|documentation|reconcil\w*)\b/gi;

const LIMITS = {
  zh: { longBeat: 80, averageBeat: 72, longNote: 120 },
  en: { longBeat: 45, averageBeat: 40, longNote: 60 },
} as const;
const LONG_BEATS_ALLOWED = 2;
const PAPERWORK_ALLOWED = 7;
const NOTES_ALLOWED = 5;
/** Each beat becomes about a paragraph. A long step list becomes a ledger of errands. */
const BEATS_ALLOWED = 12;

function hasPacingSchedule(text: string, language: "zh" | "en"): boolean {
  if (language === "en") {
    return /\b(?:by word|first\s+\d+\s+words?)\b/i.test(text)
      || (text.match(/\b\d{2,4}\s+words?\b/gi) ?? []).length >= 3;
  }
  if (/前\s*\d+\s*字|\d+\s*字(?:完成|内)|字数进度/.test(text)) return true;
  // "50开场、100遇险" allocates the chapter. "6块" and a numbered layer do not.
  return (text.match(/\d{2,4}(?![\d.块枚个次层年月日处步条行场节拍])[\u4e00-\u9fff]/g) ?? []).length >= 3;
}

export function assessMemoDensity(body: string, language: "zh" | "en"): MemoDensityReport {
  const limits = LIMITS[language];
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const notesStart = lines.findIndex((line) => /^##\s*(?:备注|Notes)\s*$/i.test(line.trim()));
  const scenesStart = lines.findIndex((line) => /^##\s*(?:场次|Scenes)\s*$/i.test(line.trim()));
  const sceneLines = lines.slice(scenesStart >= 0 ? scenesStart + 1 : 0, notesStart >= 0 ? notesStart : undefined);
  const noteLines = notesStart >= 0 ? lines.slice(notesStart + 1) : [];
  const bullets = (section: ReadonlyArray<string>) =>
    section.map((line) => line.trim()).filter((line) => /^[-*]\s+/.test(line)).map((line) => line.replace(/^[-*]\s+/, ""));

  const beats = bullets(sceneLines);
  const notes = bullets(noteLines);
  const measure = (text: string) => language === "en"
    ? text.split(/\s+/).filter(Boolean).length
    : text.replace(/\s/g, "").length;
  const lengths = beats.map(measure);
  const averageBeatLength = lengths.length > 0 ? lengths.reduce((sum, value) => sum + value, 0) / lengths.length : 0;
  const longBeats = beats.filter((_, index) => lengths[index]! > limits.longBeat);

  const counts = new Map<string, number>();
  for (const match of sceneLines.join("\n").matchAll(language === "en" ? EN_PAPERWORK : ZH_PAPERWORK)) {
    const term = match[0].toLowerCase();
    counts.set(term, (counts.get(term) ?? 0) + 1);
  }
  const paperwork = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const paperworkTotal = paperwork.reduce((sum, [, count]) => sum + count, 0);
  const longNotes = notes.filter((note) => measure(note) > limits.longNote).length;
  const pacingSchedule = hasPacingSchedule([...sceneLines, ...noteLines.filter(line => !isAuthorDeadlineNote(line, language))].join("\n"), language);

  const dense = longBeats.length > LONG_BEATS_ALLOWED
    || averageBeatLength > limits.averageBeat
    || paperworkTotal > PAPERWORK_ALLOWED
    || longNotes > 0
    || notes.length > NOTES_ALLOWED
    || beats.length > BEATS_ALLOWED
    || pacingSchedule;
  return {
    beats: beats.length, averageBeatLength, longBeats, paperwork,
    noteCount: notes.length, longNotes, notesMissing: notesStart < 0 || notes.length === 0,
    pacingSchedule, dense,
  };
}

/**
 * A memo with no notes leaves every figure inside the beats, so the writer
 * narrates the ledger. Kept out of `dense` because a persisted non-autonomous
 * memo is judged as a ledger on density alone.
 */
export function memoNotesFeedback(language: "zh" | "en"): string {
  return language === "en"
    ? "This memo has no notes, so the facts and figures sit inside the beats and the writer will narrate them. Keep the scenes exactly as they are and add a ## Notes section: one \"- \" line per fact the writer must check — system choices and running counts, income, spending and balances, power levels, abilities and effects, what each character knows and is, timeline, inventory and ownership, locked story results, and what must not happen in this chapter. Do not repeat the scenes there."
    : "这份章纲没有备注，事实和数字就留在节拍里，写手会把它们当正文念出来。场次原样保留，补上「## 备注」一节：每条「- 」一行，只放写手必须核对的事实——系统或金手指的选择与累计次数、钱财收支与余额、能力等级与特效、人物认知与身份、时间线与库存归属、已锁定的剧情结果，以及本章不能发生的事。不要在备注里重复场次内容。";
}

/** What the planner is told when its memo comes back too dense; it resubmits once. */
export function memoDensityFeedback(report: MemoDensityReport, language: "zh" | "en"): string {
  const limits = LIMITS[language];
  const paperworkTotal = report.paperwork.reduce((sum, [, count]) => sum + count, 0);
  const excerpt = (beat: string) => (language === "en" ? beat.split(/\s+/).slice(0, 12).join(" ") : beat.slice(0, 24)) + "…";
  if (language === "en") {
    return [
      "This memo is too dense: written beat by beat it would read as a report. Keep the goal, the scenes, the people, the figures that matter and how the chapter ends, and submit the memo again with these changes:",
      report.longBeats.length > LONG_BEATS_ALLOWED || report.averageBeatLength > limits.averageBeat
        ? `- Each beat is one short sentence naming what changes. Fold extra steps of the same errand into that beat instead of splitting them into separate visits, such as: ${report.longBeats.slice(0, 4).map(excerpt).join(" / ")}`
        : "",
      report.beats > BEATS_ALLOWED
        ? `- ${report.beats} beats would be written as a ledger. Keep one beat per change in power, resources, knowledge, relationship, risk or direction. Fold travel, tidying, reporting, courtesy, repeated confirmation and how-to into the change they belong to.`
        : "",
      report.pacingSchedule
        ? "- Delete the word-count schedule. Keep only explicitly assigned deadlines as an Author deadline: note."
        : "",
      paperworkTotal > PAPERWORK_ALLOWED
        ? `- Procedure fills the scenes (${report.paperwork.slice(0, 6).map(([term, count]) => `${term} ×${count}`).join(", ")}). In each scene keep only the step that changes the situation, as an outcome, and drop the rest or fold it into a pass-over line. Give the beats to the people: what each wants, how they push, who gives way, who pays for it.`
        : "",
      report.longNotes > 0 || report.noteCount > NOTES_ALLOWED
        ? `- The memo has ${report.noteCount} notes. Keep at most ${NOTES_ALLOWED}, one sentence each. Shorten any notes exceeding ${limits.longNote} words. Keep only the figures the writer must check, the facts that must match, and what must not happen.`
        : "",
    ].filter(Boolean).join("\n");
  }
  return [
    "这份章纲太密，写手一条一段写出来会像公文。目标、场次、人物、要紧的数字和结局都不变，按下面改完重新提交：",
    report.longBeats.length > LONG_BEATS_ALLOWED || report.averageBeatLength > limits.averageBeat
      ? `- 每条节拍一句短话，不超过60字，写这一下局面变了什么。同一次事情里的后续步骤并进这一条，不要拆成往返。字数进度从节拍里删掉。比如：${report.longBeats.slice(0, 4).map(excerpt).join("／")}`
      : "",
    report.beats > BEATS_ALLOWED
      ? `- 现有${report.beats}条节拍，写成正文会变成流水账。只留改变实力、资源、认知、关系、风险或下一步的事，一条一个变化。赶路、整理、汇报、客套、重复确认和做事的手法并进相关的那一条。`
      : "",
    report.pacingSchedule
      ? "- 删掉自行按字数切分的进度，例如“开场50字、遇险100字”。作者明确指定的结果与最迟字数保留在以“作者期限：”开头的备注里。"
      : "",
    paperworkTotal > PAPERWORK_ALLOWED
      ? `- 手续和文书占满了场次（${report.paperwork.slice(0, 6).map(([term, count]) => `${term}×${count}`).join("、")}）。每场戏只留改变局面的那一步，写成结果，其余删掉或并进带过的一句。节拍留给人：谁想要什么，怎么争，谁让了步，谁吃了亏。`
      : "",
    report.longNotes > 0 || report.noteCount > NOTES_ALLOWED
      ? `- 现有${report.noteCount}条备注，最多${NOTES_ALLOWED}条。备注每条一句，超过${limits.longNote}字的压短，只留写手要核对的数字、必须和前文对上的事实、这一章不能发生的事。来历、规则出处和手续细节删掉，别用顿号、分号把几件事并进一条。`
      : "",
  ].filter(Boolean).join("\n");
}
