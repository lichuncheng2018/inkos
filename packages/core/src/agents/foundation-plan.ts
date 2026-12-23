import type { Static } from "@sinclair/typebox";
import { validateFoundationSpan, type Volume, type VolumeArcsSchema, type ChapterCardsSchema } from "./architect-tool.js";

type Arcs = Static<typeof VolumeArcsSchema>;
type Cards = Static<typeof ChapterCardsSchema>;
type Section = Volume["sections"][number];
interface Window {
  first: number;
  last: number;
  volume: string;
  previous: Section[];
}
type Request<T> = (window: Window, validate: (value: T) => T) => Promise<T>;

function invalid(code: string, chapter: number, detail: string): never {
  throw Object.assign(new Error(`${code} at chapter ${chapter}: ${detail}`), {code, chapter});
}

export function validateChapterCards(value: Cards, from: number, to: number, outcomes: ReadonlyMap<string,number>) {
  const seen = new Map(outcomes);
  let next = from;
  for (const card of value.chapters) {
    if (card.chapter !== next || next > to)
      invalid("FOUNDATION_CHAPTER_ORDER", next, `expected ${from}–${to}, got ${card.chapter}`);
    const result = card.outcome.replace(/[\s。.!！?？]+/gu, "");
    if (!result || result === card.action.replace(/[\s。.!！?？]+/gu, ""))
      invalid("FOUNDATION_MISSING_CHANGE", next, "give a distinct observable result");
    if (seen.has(result))
      invalid("FOUNDATION_REPEATED_CHANGE", next, `same outcome as chapter ${seen.get(result)}`);
    seen.set(result, next++);
  }
  if (next <= to) invalid("FOUNDATION_MISSING_CHAPTER", next, `complete through ${to}`);
  return value;
}

export function chapterSection(card: Cards["chapters"][number], language: "zh" | "en"): Section {
  return {firstChapter:card.chapter,lastChapter:card.chapter,heading:card.title.trim(),
    direction:[card.action.trim(),card.outcome.trim()].join(language === "zh" ? "" : " ")};
}

/** Keep the original book/volume boundaries. Each worker validates its own slice
 * before returning so a correction never regenerates the completed volumes. */
export async function expandFoundationVolumes(input: {
  volumes: readonly Volume[];
  target: number;
  language: "zh" | "en";
  maxTokens: number;
  arcs: Request<Arcs>;
  cards: (window: Window & Arcs, validate: (value: Cards) => Cards) => Promise<Cards>;
}): Promise<Volume[]> {
  validateFoundationSpan(input.volumes, input.target);
  const volumes: Volume[] = [];
  const outcomes = new Map<string, number>();
  const previous: Section[] = [];
  const batchSize = Math.max(1, Math.min(20, Math.floor(input.maxTokens / 300)));
  const arcWindow = batchSize * 4;
  for (const volume of input.volumes) {
    const start = volume.sections[0]!.firstChapter;
    const end = volume.sections.at(-1)!.lastChapter;
    const sections: Section[] = [];
    const summary = volume.sections.map(s => s.direction.trim()).join(" ");
    for (let first = start; first <= end; first += arcWindow) {
      const last = Math.min(first + arcWindow - 1, end);
      const window = {first, last, previous: previous.slice(-2), volume: volume.title};
      const validateArcs = (value: Arcs) => {
        validateFoundationSpan([{title: volume.title, sections: value.arcs}], last, first, 5);
        return value;
      };
      const {arcs} = validateArcs(await input.arcs(window, validateArcs));
      for (let from = first; from <= last; from += batchSize) {
        const to = Math.min(from + batchSize - 1, last);
        const validateCards = (value: Cards) => validateChapterCards(value, from, to, outcomes);
        const batch = {...window, first: from, last: to, previous: previous.slice(-2), arcs};
        const {chapters} = validateCards(await input.cards(batch, validateCards));
        for (const card of chapters) {
          outcomes.set(card.outcome.replace(/[\s。.!！?？]+/gu, ""), card.chapter);
          const section = chapterSection(card, input.language);
          sections.push(section);
          previous.push(section);
          if (previous.length > 2) previous.shift();
        }
      }
    }
    volumes.push({title: volume.title, summary, sections});
  }
  validateFoundationSpan(volumes, input.target, 1, 1);
  return volumes;
}

export function checkStandingRules<T extends {bookRules:string;bookRulesData:{prohibitions:string[]}}>(rules:T):T {
  const transient = /^(?:本次|这次|此次|当前任务|创书阶段)?\s*(?:不写新章|不写正文|只初始化(?:书籍)?|只建书|只创书|do not write (?:any )?(?:new )?chapters?(?: this time)?|only initialize the book)$/iu;
  for (const line of [rules.bookRules, ...rules.bookRulesData.prohibitions]) {
    const scope = line.split(/[，。；,;.\n]/u).find(part => transient.test(part.replace(/^\s*[-*#\s]+/u,"").trim()));
    if (scope) throw Object.assign(new Error(`Remove task-only instruction from standing story rules: ${scope}`),
      {code:"FOUNDATION_TEMPORARY_RULE"});
  }
  return rules;
}
