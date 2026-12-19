import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import type { ReaderMemoryItem, ReaderSimulationResult } from "../agents/reader-simulator.js";
import type { AuditResult } from "../agents/continuity.js";
import { renderChapterDocument } from "../utils/chapter-document.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { routeChapterReviewFinding, selectProseCleanupTargets } from "./chapter-review.js";

// [chapters without reinforcement, maximum retained entries] per memory category.
const limits = {
  knowledge: [12, 6], impression: [16, 5], expectation: [40, 8], question: [30, 5],
  emotion: [4, 4], fatigue: [6, 4], payoff: [8, 4],
} as const;
export const ReaderSnapshot = z.object({
  summary: z.string().max(300).optional(),
  version: z.literal(1), chapter: z.number().int(), lineage: z.string(),
  items: z.array(z.object({
    id: z.string().max(32), since: z.number().int().positive(), updated: z.number().int().positive(),
    kind: z.enum(["knowledge", "impression", "expectation", "question", "emotion", "fatigue", "payoff"]),
    text: z.string().max(180),
  })).max(36),
});

export interface ReaderHistory {
  lineage: string;
  items: ReaderMemoryItem[];
  previousEnding?: string;
}

export const readerPath = (chapter: number) =>
  join("story", "runtime", `chapter-${String(chapter).padStart(4, "0")}.reader.json`);

function advance(lineage: string, chapter: number, document: string) {
  return createHash("sha256").update(JSON.stringify([lineage, chapter, document.trim().replaceAll("\r\n", "\n")])).digest("hex");
}

function recent(items: ReaderMemoryItem[], chapter: number) {
  return items.filter((item, i) => {
    const [age, count] = limits[item.kind];
    return item.since <= item.updated && item.updated <= chapter && chapter - item.updated < age
      && items.slice(0, i).filter(other => other.kind === item.kind).length < count;
  });
}

// Check actual published text, including manual edits. A changed ancestor makes
// all later impressions suspect. Recover the last matching prefix, never a future chapter.
export async function readReaderHistory(bookDir: string, chapter: number): Promise<ReaderHistory> {
  if (chapter <= 1) return { lineage: "", items: [] };
  const dir = join(bookDir, "chapters");
  const files = (await readdir(dir)).filter(name => /^\d+_.*\.md$/u.test(name))
    .map(name => ({ name, n: Number(name.split("_")[0]) }))
    .filter(({ n }) => n < chapter).sort((a, b) => a.n - b.n);
  const hashes = new Map<number, string>();
  let lineage = "", previousEnding: string | undefined;
  for (let start = 0; start < files.length; start += 24) {
    const batch = files.slice(start, start + 24);
    const docs = await Promise.all(batch.map(file => readFile(join(dir, file.name), "utf8")));
    batch.forEach(({ n }, i) => {
      const document = docs[i]!;
      lineage = advance(lineage, n, document);
      hashes.set(n, lineage);
      if (n === chapter - 1) previousEnding = document.trim().slice(-1200);
    });
  }
  const snapshots = await readdir(join(bookDir, "story", "runtime")).catch(() => [] as string[]);
  const available = new Set(snapshots);
  for (const { n } of files.reverse()) {
    const path = readerPath(n);
    if (!available.has(basename(path))) continue;
    try {
      const saved = ReaderSnapshot.parse(JSON.parse(await readFile(join(bookDir, path), "utf8")));
      if (saved.chapter === n && saved.lineage === hashes.get(n)) {
        return { lineage, previousEnding, items: recent(saved.items, chapter - 1) };
      }
    } catch { /* Ignore incomplete or incompatible reader snapshots. */ }
  }
  return { lineage, previousEnding, items: [] };
}

export function readerAdvice(history: ReaderHistory, chapter: number) {
  const signals = history.items.filter(item => ["expectation", "question", "fatigue", "payoff"].includes(item.kind))
    .slice(0, 10).map(({ kind, text, since, updated }) => ({ kind, text, since, updated, chaptersElapsed: chapter - 1 - since }));
  return signals.length ? JSON.stringify(signals) : undefined;
}

export interface SerialReading {
  content: string;
  title: string;
  result: ReaderSimulationResult;
}

export function readerCheckpoint(history: ReaderHistory, chapter: number, title: string, content: string,
  language: "zh" | "en", reading?: SerialReading) {
  const items = [...history.items];
  const sameTitle = reading?.title === title;
  const unchanged = sameTitle && reading.content === content;
  const notes = sameTitle ? reading.result.notes ?? [] : [];
  for (const [i, note] of notes.entries()) {
    // A correction can invalidate the entire interpretation. Retain only notes
    // grounded in the unchanged prefix and let the next reader see the real ending.
    const start = content.indexOf(note.quote);
    if (!note.quote.trim() || start < 0 || !note.text.trim()) continue;
    if (!unchanged && (start !== content.lastIndexOf(note.quote)
      || !reading!.content.startsWith(content.slice(0, start + note.quote.length)))) continue;
    const index = items.findIndex(item => item.id === note.replaces && item.updated < chapter
      && (item.kind === note.kind || (note.kind === "payoff" && ["question", "expectation"].includes(item.kind))));
    if (items.some((item, position) => position !== index && item.kind === note.kind && item.text === note.text)) continue;
    const prior = index < 0 ? undefined : items.splice(index, 1)[0];
    items.unshift({ id: prior?.id ?? `${chapter}-${i}`, since: prior?.since ?? chapter, updated: chapter,
      kind: note.kind, text: note.text.slice(0, 180) });
  }
  return {
    version: 1 as const, chapter, lineage: advance(history.lineage, chapter, renderChapterDocument(chapter, title, content, language)),
    items: recent(items, chapter), ...(unchanged ? { summary: reading.result.summary } : {}),
  };
}

// Only localized, uniquely cited problems may enter the normal cleanup pass.
// The regular review owns structural decisions and takes precedence on overlap.
export function mergeReaderIssues(audit: AuditResult, reading: SerialReading, chapter: number, opening?: string): AuditResult {
  const { content, result } = reading;
  if (audit.unavailable || audit.observations.some(item => item.assessment === "issue"
    && (["structural", "canon"].includes(routeChapterReviewFinding(item)) || item.code === "story-structure"))) return audit;
  const occupied = audit.observations.flatMap(item => item.assessment === "issue"
    ? (item.sourceRefs ?? []).flatMap(ref => {
      const start = content.indexOf(ref.quote);
      return ref.sourceId === `chapter-${chapter}` && start >= 0 ? [{ start, end: start + ref.quote.length }] : [];
    }) : []);
  const extra = [];
  let remaining = content.length / 2;
  for (const item of result.observations) {
    if (item.assessment !== "issue" || item.sourceRefs?.length !== 1) continue;
    const quote = item.sourceRefs[0]!.quote;
    const start = content.indexOf(quote);
    const end = start + quote.length;
    if (!quote.trim() || quote.length > Math.min(600, remaining) || start < (opening?.length ?? 0)
      || occupied.some(range => start < range.end && end > range.start)) continue;
    const candidate = { ...item, code: "prose-readability-reader", targetHash: chapterReviewContentHash(content, chapter) };
    const selected = selectProseCleanupTargets(content, chapter, { ...audit, observations: [candidate] });
    if (!selected.findings.length) continue;
    occupied.push({ start, end });
    remaining -= quote.length;
    extra.push(candidate);
  }
  return extra.length ? { ...audit, observations: [...audit.observations, ...extra] } : audit;
}
