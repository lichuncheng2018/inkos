import type { ChapterMemo, ContextPackage } from "../models/input-governance.js";
import { distinctLongformReferences } from "./longform-context.js";

/**
 * Separate the planner's Notes section for the writer only. The persisted
 * memo, audit context and state settlement still see the complete plan.
 */
export function splitChapterMemoBody(body: string): { scenes: string; notes: string } {
  const text = body.replace(/\r\n?/g, "\n").trim();
  const heading = /^ {0,3}##[ \t]+(?:备注|Notes)[ \t]*#*[ \t]*$/im.exec(text);
  if (!heading) return { scenes: text, notes: "" };
  const rest = text.slice(heading.index + heading[0].length);
  const nextSection = rest.search(/^ {0,3}#{1,2}[ \t]+\S/m);
  const after = nextSection < 0 ? "" : rest.slice(nextSection).trim();
  return {
    scenes: [text.slice(0, heading.index).trim(), after].filter(Boolean).join("\n\n"),
    notes: (nextSection < 0 ? rest : rest.slice(0, nextSection)).trim(),
  };
}

export function renderMemoAsNarrativeBlock(
  memo: ChapterMemo,
  language: "zh" | "en" = "zh",
): { task: string; notes: string } {
  const isEn = language === "en";
  const sections: string[] = [];

  sections.push(`## ${isEn ? "Goal" : "目标"}\n- ${memo.goal}`);

  if (memo.threadRefs.length > 0) {
    const threads = memo.threadRefs.map((id) => `- ${id}`).join("\n");
    sections.push(`## ${isEn ? "Thread Refs" : "关联线索"}\n${threads}`);
  }

  const split = splitChapterMemoBody(memo.body);
  // A beat that says what does not happen hands the writer a sentence to narrate;
  // the constraint is kept, but as a note the writer checks rather than a beat it writes.
  const { scenes, moved } = isEn ? { scenes: split.scenes, moved: [] } : withoutNegativeBeats(split.scenes);
  const notes = [split.notes, ...moved.map(clause => `- 本章不发生：${clause}`)].filter(Boolean).join("\n");
  if (scenes) sections.push(scenes);
  return { task: sections.join("\n\n"), notes };
}

/** A planning constraint about what is not, not yet or only so: something to check, never something to tell the reader. */
const NEGATIVE_CONSTRAINT = /不是|不能|不得|不要|不会|不再|不安排|不重演|不揭晓|不透露|不提前|不选|不发生|尚未|未|最早|只能|仍按|才(?:登场|领|掌握|入池|揭晓)/u;

export function isNegativeConstraint(line: string): boolean {
  return NEGATIVE_CONSTRAINT.test(line);
}

/** Separate a memo's notes into figures to check and limits on what may happen. */
export function partitionMemoNotes(notes: string): { facts: string; limits: string } {
  const facts: string[] = [];
  const limits: string[] = [];
  for (const line of notes.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    (/^\s*[-*]\s/u.test(line) && isNegativeConstraint(line) ? limits : facts).push(line);
  }
  return { facts: facts.join("\n").trim(), limits: limits.join("\n").trim() };
}

/** A clause that only rules something out: "没有另造袭击来验证", "也不安排额外战斗". */
const NEGATIVE_BEAT = /^(?:也|并|都|再|且|而)?(?:没有|没|不|未|并未|不再|无需|不必)[^，。；！？]*(?:另|额外|安排|重演|验证|揭晓|透露|提前|登场|袭击|战斗|打斗|失灵|意外)[^，。；！？]*$/u;

function withoutNegativeBeats(scenes: string): { scenes: string; moved: string[] } {
  const moved: string[] = [];
  const lines = scenes.split("\n").map((line) => {
    if (/^\s*#/u.test(line) || !line.trim()) return line;
    const prefix = /^\s*(?:[-*]\s+)?/u.exec(line)![0];
    const sentences = line.slice(prefix.length).match(/[^。！？]+[。！？]?/gu) ?? [];
    const kept = sentences.map((sentence) => {
      const end = /[。！？]$/u.test(sentence) ? sentence.slice(-1) : "";
      const clauses = (end ? sentence.slice(0, -1) : sentence).split(/[，；]/u);
      const remaining = clauses.filter((clause) => {
        if (!NEGATIVE_BEAT.test(clause.trim())) return true;
        moved.push(clause.trim());
        return false;
      });
      if (remaining.length === clauses.length) return sentence;
      return remaining.length ? `${remaining.join("，")}${end || "。"}` : "";
    }).join("");
    return kept.trim() ? prefix + kept : "";
  });
  return { scenes: lines.join("\n").replace(/\n{3,}/gu, "\n\n").trim(), moved };
}

export function isAuthorDeadlineNote(line: string, language: "zh" | "en"): boolean {
  return (language === "en" ? /^\s*[-*]\s+Author deadline:/i : /^\s*[-*]\s+作者期限[:：]/u).test(line);
}

export function buildNarrativeIntentBrief(
  chapterIntent: string,
  _language: "zh" | "en" = "zh",
): string {
  return chapterIntent.trim();
}

export function renderNarrativeSelectedContext(
  entries: ReadonlyArray<ContextPackage["selectedContext"][number]>,
  language: "zh" | "en" = "zh",
): string {
  const heading = language === "en" ? "Context" : "上下文";
  const reasonLabel = language === "en" ? "reason" : "原因";
  const detailLabel = language === "en" ? "detail" : "细节";

  return entries.map(distinctLongformReferences())
    .map((entry, index) => {
      const lines = [
        `### ${heading} ${index + 1}`,
        JSON.stringify({source:entry.source,protection:entry.protection}),
        `- ${reasonLabel}: ${entry.reason}`,
        entry.excerpt ? `- ${detailLabel}: ${entry.excerpt}` : "",
      ].filter(Boolean);
      return lines.join("\n");
    })
    .join("\n\n");
}
