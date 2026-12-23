import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chatCompletion, createLLMClient, PipelineRunner, type BookConfig, type LLMClient, type LLMMessage, type ProjectConfig } from "@actalk/inkos-core";

import {
  SIGNING_EDITOR_AGENT,
  type SigningEditorReviewChapterScope,
  type SigningEditorReviewDimension,
  type SigningEditorReviewEvidence,
  type SigningEditorReviewFix,
  type SigningEditorReviewModel,
  type SigningEditorReviewResult,
  type SigningEditorReviewScope,
} from "../shared/signing-editor-review.js";

export { SIGNING_EDITOR_AGENT };
export type EditorReviewChapterScope = SigningEditorReviewChapterScope;
export type EditorReviewScope = SigningEditorReviewScope;
export type EditorReviewDimension = SigningEditorReviewDimension;
export type EditorReviewEvidence = SigningEditorReviewEvidence;
export type EditorReviewFix = SigningEditorReviewFix;
export type EditorReviewModel = SigningEditorReviewModel;
export type EditorReviewResult = SigningEditorReviewResult;

export interface EditorReviewRuntime {
  readonly client: LLMClient;
  readonly model: string;
  readonly service?: string;
  readonly source: "override" | "default";
}

interface LoadedChapter {
  readonly number: number;
  readonly title: string;
  readonly content: string;
}

interface PromptChapter extends EditorReviewChapterScope {
  readonly text: string;
}

export class EditorReviewError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "EditorReviewError";
  }
}

const FOCUS_COUNT = 3;
const FOCUS_PER_CHAPTER = 12_000;
const LATER_BUDGET = 9_000;
const LATER_MAX_CHAPTERS = 8;
const LATER_PER_CHAPTER = 1_500;
const MAX_OUTPUT_TOKENS = 2_048;
const MAX_EVIDENCE = 8;
const DISCUSSION_HEADING = /^#{1,6}\s*(?:讨论|闲聊|作者的话|ps|p\.s\.|notes?|discussion)\b/i;

const DIMENSIONS = [
  { key: "clarity", zh: "表达清晰度", en: "Clarity" },
  { key: "style_consistency", zh: "文风统一", en: "Style consistency" },
  { key: "immersion", zh: "代入感", en: "Immersion" },
  { key: "character_voice", zh: "人物辨识", en: "Character distinctiveness" },
  { key: "selling_point", zh: "卖点", en: "Selling point" },
  { key: "read_on", zh: "追读动力", en: "Read-on pull" },
] as const;

const DIMENSION_ALIASES: Record<string, typeof DIMENSIONS[number]["key"]> = {
  clarity: "clarity",
  "表达清晰度": "clarity",
  "表达清晰": "clarity",
  style_consistency: "style_consistency",
  "文风统一": "style_consistency",
  "文风": "style_consistency",
  immersion: "immersion",
  "代入感": "immersion",
  character_voice: "character_voice",
  "人物辨识": "character_voice",
  "人物辨识度": "character_voice",
  selling_point: "selling_point",
  "卖点": "selling_point",
  read_on: "read_on",
  "追读动力": "read_on",
  "追读": "read_on",
};

export function editorReviewDisclaimer(language: "zh" | "en"): string {
  return language === "en"
    ? "Simulated acquiring-editor feedback for pre-submission self-review only. It is not platform feedback and does not promise or predict acceptance or a contract."
    : "这是模拟签约编辑意见，仅供投稿前自查参考，不代表平台，也不构成签约或过稿承诺。";
}

export function editorReviewBusyMessage(language: "zh" | "en"): string {
  return language === "en"
    ? "This book is already being reviewed. Wait for the current review to finish, then try again."
    : "这本书正在审稿中，请等本次审稿完成后再试。";
}

function noManuscriptMessage(language: "zh" | "en"): string {
  return language === "en"
    ? "There is no saved submission prose yet. Save at least one chapter, then try again."
    : "还没有已保存的投稿正文。先保存至少一章，再来审稿。";
}

function unreadableMessage(language: "zh" | "en"): string {
  return language === "en"
    ? "The saved chapter files could not be read. Check the chapter list, save the chapter again, and retry."
    : "已保存的章节文件读不出来。请检查章节列表、重新保存章节后再试。";
}

function modelFailedMessage(language: "zh" | "en"): string {
  return language === "en"
    ? "The review model did not return a usable report. Check the model configuration and try again."
    : "审稿模型没有返回可用的审稿报告。请检查模型配置后重试。";
}

function isReviewStreamTimeout(error: unknown): boolean {
  return error instanceof Error && /\bstream_timeout\b|upstream response stream timed out/i.test(error.message);
}

function invalidOutputMessage(language: "zh" | "en"): string {
  return language === "en"
    ? "The model returned an incomplete or invalid review report. Please retry."
    : "模型返回的审稿报告不完整或格式不合法，请重试。";
}

function trimExcerptStart(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  const hard = text.slice(0, maxChars);
  const lastBreak = hard.lastIndexOf("\n");
  const cut = lastBreak > maxChars * 0.6 ? hard.slice(0, lastBreak) : hard;
  return cut.trimEnd();
}

function excerptStartEnd(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const eol = String.fromCharCode(10);
  const marker = eol + eol + "……（中段略）……" + eol + eol;
  const available = Math.max(40, maxChars - marker.length);
  const headBudget = Math.floor(available * 0.78);
  const tailBudget = available - headBudget;
  const head = trimExcerptStart(text, headBudget);
  const rawTail = text.slice(text.length - tailBudget);
  const firstBreak = rawTail.search(/[。！？!?\n]/);
  const tail = firstBreak >= 0 && firstBreak < tailBudget * 0.4
    ? rawTail.slice(firstBreak + 1).trimStart()
    : rawTail.trimStart();
  return (head + marker + tail).slice(0, maxChars).trim();
}

function normalizeChapterBody(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && !lines[0]!.trim()) lines.shift();
  if (lines.length > 0 && /^#\s+\S/.test(lines[0]!.trim())) lines.shift();
  const discussionIndex = lines.findIndex((line) => DISCUSSION_HEADING.test(line.trim()));
  if (discussionIndex >= 0) lines.splice(discussionIndex);
  return lines.join("\n").trim();
}

async function loadSavedChapters(bookDir: string, language: "zh" | "en"): Promise<LoadedChapter[]> {
  const chaptersDir = join(bookDir, "chapters");
  let entries: string[];
  try {
    entries = await readdir(chaptersDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new EditorReviewError(422, "EDITOR_REVIEW_UNREADABLE", unreadableMessage(language));
  }
  const fileByNumber = new Map<number, string>();
  for (const name of entries) {
    const match = /^(\d+)_[^/]*\.md$/u.exec(name);
    if (!match) continue;
    const number = Number(match[1]);
    if (!fileByNumber.has(number)) fileByNumber.set(number, name);
  }
  const indexEntries: Array<{ number: number; title: string }> = [];
  try {
    const parsed = JSON.parse(await readFile(join(chaptersDir, "index.json"), "utf-8")) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const number = Number((item as { number?: unknown })?.number);
        const title = (item as { title?: unknown })?.title;
        if (Number.isInteger(number) && number > 0) {
          indexEntries.push({ number, title: typeof title === "string" ? title.trim() : "" });
        }
      }
    }
  } catch {
    // A missing index still lets us review the saved chapter files.
  }
  const targets = (indexEntries.length > 0 ? indexEntries : [...fileByNumber.keys()].sort((left, right) => left - right).map((number) => ({ number, title: "" })))
    .filter((entry, index, list) => list.findIndex((item) => item.number === entry.number) === index)
    .sort((left, right) => left.number - right.number);
  if (targets.length === 0) return [];
  const loaded: LoadedChapter[] = [];
  for (const target of targets) {
    const file = fileByNumber.get(target.number);
    if (!file) continue;
    let body: string;
    try {
      body = normalizeChapterBody(await readFile(join(chaptersDir, file), "utf-8"));
    } catch {
      throw new EditorReviewError(422, "EDITOR_REVIEW_UNREADABLE", unreadableMessage(language));
    }
    if (!body) continue;
    const fallbackTitle = file.replace(/^\d+_/u, "").replace(/\.md$/u, "");
    loaded.push({
      number: target.number,
      title: target.title || fallbackTitle || (language === "en" ? "Chapter " + target.number : "第" + target.number + "章"),
      content: body,
    });
  }
  return loaded;
}

function pickEvenly<T>(items: readonly T[], limit: number): T[] {
  if (items.length <= limit) return [...items];
  if (limit <= 1) return items.length > 0 ? [items[0]!] : [];
  const picked: T[] = [];
  const indexes = new Set<number>();
  for (let index = 0; index < limit; index += 1) {
    const position = Math.round((index * (items.length - 1)) / (limit - 1));
    if (!indexes.has(position)) {
      indexes.add(position);
      picked.push(items[position]!);
    }
  }
  return picked;
}

function buildPromptChapters(chapters: readonly LoadedChapter[]): { prompt: PromptChapter[]; scope: EditorReviewScope } {
  const focus = chapters.slice(0, FOCUS_COUNT);
  const later = chapters.slice(FOCUS_COUNT);
  const sampledLater = pickEvenly(later, LATER_MAX_CHAPTERS);
  const sampledLaterNumbers = new Set(sampledLater.map((chapter) => chapter.number));
  const laterPerChapter = sampledLater.length > 0
    ? Math.min(LATER_PER_CHAPTER, Math.floor(LATER_BUDGET / sampledLater.length))
    : 0;
  const promptChapters: PromptChapter[] = [];
  const scopeChapters: EditorReviewChapterScope[] = [];
  const omitted: number[] = [];

  for (const chapter of focus) {
    const totalChars = chapter.content.length;
    if (totalChars <= FOCUS_PER_CHAPTER) {
      promptChapters.push({ number: chapter.number, title: chapter.title, totalChars, includedChars: totalChars, mode: "full", text: chapter.content });
      scopeChapters.push({ number: chapter.number, title: chapter.title, totalChars, includedChars: totalChars, mode: "full" });
    } else {
      const text = excerptStartEnd(chapter.content, FOCUS_PER_CHAPTER);
      promptChapters.push({ number: chapter.number, title: chapter.title, totalChars, includedChars: text.length, mode: "excerpt", excerpt: "start-end", text });
      scopeChapters.push({ number: chapter.number, title: chapter.title, totalChars, includedChars: text.length, mode: "excerpt", excerpt: "start-end" });
    }
  }

  for (const chapter of later) {
    if (!sampledLaterNumbers.has(chapter.number)) {
      omitted.push(chapter.number);
      continue;
    }
    const totalChars = chapter.content.length;
    const budget = Math.max(1, laterPerChapter);
    if (totalChars <= budget) {
      promptChapters.push({ number: chapter.number, title: chapter.title, totalChars, includedChars: totalChars, mode: "full", text: chapter.content });
      scopeChapters.push({ number: chapter.number, title: chapter.title, totalChars, includedChars: totalChars, mode: "full" });
    } else {
      const text = trimExcerptStart(chapter.content, budget);
      promptChapters.push({ number: chapter.number, title: chapter.title, totalChars, includedChars: text.length, mode: "excerpt", excerpt: "start", text });
      scopeChapters.push({ number: chapter.number, title: chapter.title, totalChars, includedChars: text.length, mode: "excerpt", excerpt: "start" });
    }
  }

  scopeChapters.sort((left, right) => left.number - right.number);
  const includedChars = scopeChapters.reduce((sum, chapter) => sum + chapter.includedChars, 0);
  return {
    prompt: promptChapters,
    scope: {
      totalChapters: chapters.length,
      focusChapterNumbers: focus.map((chapter) => chapter.number),
      laterChapterNumbers: later.map((chapter) => chapter.number),
      omittedChapterNumbers: omitted.sort((left, right) => left - right),
      truncated: scopeChapters.some((chapter) => chapter.mode === "excerpt") || omitted.length > 0,
      includedChars,
      maxChars: FOCUS_COUNT * FOCUS_PER_CHAPTER + LATER_BUDGET,
      chapters: scopeChapters,
    },
  };
}

function buildMessages(input: {
  readonly language: "zh" | "en";
  readonly book: BookConfig;
  readonly promptChapters: readonly PromptChapter[];
  readonly scope: EditorReviewScope;
}): LLMMessage[] {
  const { language, book, promptChapters, scope } = input;
  const zh = language === "zh";
  const disclaimer = editorReviewDisclaimer(language);
  const dimensionsText = DIMENSIONS.map((dimension) => (zh ? dimension.zh : dimension.en)).join(zh ? "、" : ", ");
  const system = zh
    ? [
        "你是一名模拟签约编辑，站在商业小说平台签约编辑的视角，只读评估作者准备投稿的已保存正文。你不是平台官方，也不预测或承诺任何平台签约、推荐或过稿结果。",
        "重点审开篇前三章（不足三章则审已有章节），兼顾后面提供的后续章节，并判断现在是否建议投稿。只依据下面给出的已保存正文，不要用大纲、设定文件或想象补全正文；证据不足就明说。",
        "从六个维度给出真实、具体的判断：" + dimensionsText + "。每个维度都要落到正文表现，不要只给空泛评价。",
        "证据必须逐字引用提供的章节正文，标对章节号，最好 1 到 2 句、不超过 80 字。不要改写、拼接或编造引文。",
        "优先修改建议最多 3 条，按优先级排序，写清针对哪一章或哪类段落、具体怎么改、为什么影响签约编辑的判断。只给作者手动改稿的建议，不要代写整章，也不要假定已经修改作品。",
        "只输出一个 JSON 对象，不要代码围栏或额外解释。字段：shouldSubmitNow(boolean)、summary(string)、reasons(string[])、dimensions([{key,status,comment}])、evidence([{chapter,quote,comment}])、priorityFixes([{priority,title,action}])。dimensions 的 key 用 clarity、style_consistency、immersion、character_voice、selling_point、read_on；status 用 strong、ok、weak。",
      ].join("\n")
    : [
        "You are a simulated acquiring editor reviewing saved submission prose from the point of view of a commercial fiction platform editor. You are not the platform and do not predict or promise acceptance, recommendations, or a contract.",
        "Focus on the opening three chapters (or all saved chapters when fewer than three exist), also consider the later chapters supplied, and decide whether submission is advisable now. Judge only the saved prose below; do not fill gaps from outlines, canon files, or imagination.",
        "Assess six dimensions with concrete observations grounded in the prose: " + dimensionsText + ".",
        "Evidence must quote an exact verbatim span from the supplied chapter body with the correct chapter number (1-2 sentences, at most 80 characters). Never paraphrase, merge, or invent quotations.",
        "Give at most 3 prioritized fixes. Each must name the chapter or passage, the concrete change, and why it matters to an acquiring editor. Advise the author only; never rewrite a chapter or pretend changes were made.",
        "Return one JSON object only, without code fences or commentary. Fields: shouldSubmitNow (boolean), summary (string), reasons (string[]), dimensions ([{key,status,comment}]), evidence ([{chapter,quote,comment}]), priorityFixes ([{priority,title,action}]). Dimension keys: clarity, style_consistency, immersion, character_voice, selling_point, read_on; status: strong, ok, weak.",
      ].join("\n");
  const payload = {
    book: {
      title: book.title,
      genre: book.genre,
      platform: book.platform,
      status: book.status,
      targetChapters: book.targetChapters,
      chapterWordCount: book.chapterWordCount,
    },
    task: zh ? "模拟签约编辑投稿前审稿（只读）" : "Read-only simulated acquiring-editor review before submission",
    reviewScope: {
      totalChapters: scope.totalChapters,
      focusChapters: scope.focusChapterNumbers,
      laterChapters: scope.laterChapterNumbers,
      omittedChapters: scope.omittedChapterNumbers,
      includedChars: scope.includedChars,
      truncated: scope.truncated,
      note: zh
        ? "前三章为重点；后续章节为兼顾抽样。未纳入章节列在 omittedChapters，不要臆测其内容。标记 excerpt 的章节仅为节选（开头或开头加结尾），其余正文未提供。"
        : "The first three chapters are the focus; later chapters are sampled. Omitted chapters are listed in omittedChapters; do not infer their content. Chapters marked excerpt contain only a start (or start and end) excerpt.",
    },
    dimensions: DIMENSIONS.map((dimension) => ({ key: dimension.key, label: zh ? dimension.zh : dimension.en })),
    chapters: promptChapters.map((chapter) => ({
      number: chapter.number,
      title: chapter.title,
      mode: chapter.mode,
      totalChars: chapter.totalChars,
      includedChars: chapter.includedChars,
      ...(chapter.excerpt ? { excerpt: chapter.excerpt } : {}),
      text: chapter.text,
    })),
    reminder: zh
      ? ["只依据以上已保存正文", "引文必须逐字摘录", "不要修改任何正文", disclaimer]
      : ["Use only the saved chapter prose above", "Quotes must be verbatim", "Do not modify any manuscript", disclaimer],
  };
  return [
    { role: "system", content: system },
    { role: "user", content: JSON.stringify(payload) },
  ];
}

function normalizeQuoteText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[“”]/g, "\"")
    .replace(/[‘’]/g, "'")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function containsQuote(content: string, quote: string): boolean {
  if (!quote) return false;
  const normalizedContent = normalizeQuoteText(content);
  const normalizedQuote = normalizeQuoteText(quote);
  if (!normalizedQuote) return false;
  if (normalizedContent.includes(normalizedQuote)) return true;
  const compactContent = normalizedContent.replace(/\s+/g, "");
  const compactQuote = normalizedQuote.replace(/\s+/g, "");
  return compactQuote.length > 0 && compactContent.includes(compactQuote);
}

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const fence = String.fromCharCode(96).repeat(3);
  const text = raw.trim().replace(new RegExp("^" + fence + "(?:json)?\\s*", "i"), "").replace(new RegExp("\\s*" + fence + "$"), "").trim();
  const tryParse = (candidate: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined;
    } catch {
      return undefined;
    }
  };
  const direct = tryParse(text);
  if (direct) return direct;
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const character = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === "\"") inString = false;
        continue;
      }
      if (character === "\"") inString = true;
      else if (character === "{") depth += 1;
      else if (character === "}") {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParse(text.slice(start, index + 1));
          if (parsed) return parsed;
          break;
        }
      }
    }
  }
  return undefined;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveEditorReviewRuntime(projectConfig: ProjectConfig, projectRoot: string): EditorReviewRuntime {
  const pipeline = new PipelineRunner({
    client: createLLMClient(projectConfig.llm),
    model: projectConfig.llm.model,
    projectRoot,
    defaultLLMConfig: projectConfig.llm,
    modelOverrides: projectConfig.modelOverrides,
  });
  const context = pipeline.createAgentContext(SIGNING_EDITOR_AGENT);
  return {
    client: context.client,
    model: context.model,
    service: context.client.service,
    source: projectConfig.modelOverrides?.[SIGNING_EDITOR_AGENT] ? "override" : "default",
  };
}

function readDimensionStatus(value: unknown): EditorReviewDimension["status"] | null {
  if (typeof value !== "string") return null;
  const status = value.trim().toLowerCase();
  return status === "strong" || status === "ok" || status === "weak" ? status : null;
}

function parseReport(input: {
  readonly raw: string;
  readonly language: "zh" | "en";
  readonly scope: EditorReviewScope;
  readonly runtime: EditorReviewRuntime;
  readonly chapters: readonly LoadedChapter[];
}): EditorReviewResult | null {
  const parsed = extractJsonObject(input.raw);
  if (!parsed) return null;
  if (typeof parsed.shouldSubmitNow !== "boolean") return null;
  const summary = asText(parsed.summary);
  if (!summary) return null;
  const rawDimensions = parsed.dimensions;
  if (!Array.isArray(rawDimensions)) return null;
  const { language, scope, runtime, chapters } = input;
  const reasons = (Array.isArray(parsed.reasons) ? parsed.reasons : [])
    .map(asText)
    .filter(Boolean)
    .slice(0, 6);
  const byKey = new Map<string, { status: EditorReviewDimension["status"]; comment: string }>();
  for (const item of rawDimensions) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const rawKey = asText(record.key) || asText(record.label);
    const key = DIMENSION_ALIASES[rawKey.toLowerCase()] ?? DIMENSION_ALIASES[rawKey];
    if (!key) continue;
    if (byKey.has(key)) return null;
    const status = readDimensionStatus(record.status);
    if (!status) return null;
    byKey.set(key, { status, comment: asText(record.comment) || asText(record.evidence) });
  }
  if (byKey.size !== DIMENSIONS.length) return null;
  const dimensions: EditorReviewDimension[] = DIMENSIONS.map((dimension) => {
    const entry = byKey.get(dimension.key)!;
    return {
      key: dimension.key,
      label: language === "en" ? dimension.en : dimension.zh,
      status: entry.status,
      comment: entry.comment || (language === "en"
        ? "The model did not add a separate note for this dimension."
        : "模型未单独说明这一维度。"),
    };
  });
  const chapterByNumber = new Map(chapters.map((chapter) => [chapter.number, chapter]));
  const evidence: EditorReviewEvidence[] = [];
  for (const item of Array.isArray(parsed.evidence) ? parsed.evidence : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const chapter = Number(record.chapter ?? record.chapterNumber);
    const rawQuote = asText(record.quote ?? record.excerpt ?? record.text);
    if (!Number.isInteger(chapter) || !rawQuote) continue;
    const matched = chapterByNumber.get(chapter);
    const quote = rawQuote.length > 160 ? rawQuote.slice(0, 160) : rawQuote;
    const verified = matched ? containsQuote(matched.content, quote) : false;
    evidence.push({
      chapter,
      chapterTitle: matched?.title ?? (language === "en" ? "Chapter " + chapter : "第" + chapter + "章"),
      quote,
      comment: asText(record.comment) || asText(record.reason),
      verified,
    });
    if (evidence.length >= MAX_EVIDENCE) break;
  }
  const priorityFixes: EditorReviewFix[] = [];
  for (const item of Array.isArray(parsed.priorityFixes) ? parsed.priorityFixes : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const title = asText(record.title);
    const action = asText(record.action) || asText(record.advice) || asText(record.suggestion);
    if (!title && !action) continue;
    priorityFixes.push({
      priority: priorityFixes.length + 1,
      title: title || action,
      action: action || title,
    });
    if (priorityFixes.length >= 3) break;
  }
  return {
    shouldSubmitNow: parsed.shouldSubmitNow,
    summary,
    reasons,
    dimensions,
    evidence,
    priorityFixes,
    disclaimer: editorReviewDisclaimer(language),
    model: {
      name: runtime.model,
      ...(runtime.service ? { service: runtime.service } : {}),
      source: runtime.source,
    },
    scope,
  };
}

export async function runSigningEditorReview(input: {
  readonly bookDir: string;
  readonly book: BookConfig;
  readonly runtime: EditorReviewRuntime;
  readonly language: "zh" | "en";
  readonly signal?: AbortSignal;
}): Promise<EditorReviewResult> {
  const chapters = await loadSavedChapters(input.bookDir, input.language);
  if (chapters.length === 0) {
    throw new EditorReviewError(422, "EDITOR_REVIEW_NO_MANUSCRIPT", noManuscriptMessage(input.language));
  }
  const { prompt, scope } = buildPromptChapters(chapters);
  const messages = buildMessages({ language: input.language, book: input.book, promptChapters: prompt, scope });
  const requestReview = () => chatCompletion(input.runtime.client, input.runtime.model, messages, {
    maxTokens: Math.min(MAX_OUTPUT_TOKENS, input.runtime.client.defaults.maxTokens),
    retry: false,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  let raw: string;
  try {
    const response = await requestReview().catch(async (error: unknown) => {
      if (input.signal?.aborted || !isReviewStreamTimeout(error)) throw error;
      // Restart once with the original prompt. A partial JSON report cannot be resumed.
      await delay(800, undefined, { signal: input.signal });
      return requestReview();
    });
    raw = response.content;
  } catch (error) {
    if (input.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw new EditorReviewError(499, "EDITOR_REVIEW_ABORTED", input.language === "en" ? "Review cancelled." : "已取消审稿。");
    }
    if (isReviewStreamTimeout(error)) {
      throw new EditorReviewError(502, "EDITOR_REVIEW_MODEL_FAILED", input.language === "en"
        ? "The review service timed out again after one automatic retry. Please try again later."
        : "审稿服务响应超时，自动重试一次后仍未收到完整报告。请稍后再试。");
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new EditorReviewError(502, "EDITOR_REVIEW_MODEL_FAILED", modelFailedMessage(input.language) + (detail ? " " + detail : ""));
  }
  const report = parseReport({ raw, language: input.language, scope, runtime: input.runtime, chapters });
  if (!report) {
    throw new EditorReviewError(502, "EDITOR_REVIEW_INVALID_OUTPUT", invalidOutputMessage(input.language));
  }
  return report;
}
