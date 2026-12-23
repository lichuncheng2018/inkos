import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createInitialWorkManifestWrite, saveSecrets } from "@actalk/inkos-core";
import { createStudioServer } from "../api/server.js";

const AGENT_ID = "simulated-signing-editor";
const BOOK_ID = "editor-review-book";

interface UpstreamRequest {
  readonly url: string;
  readonly authorization?: string;
  readonly body: {
    readonly model: string;
    readonly stream?: boolean;
    readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  };
}

type UpstreamMode =
  | "review"
  | "timeout-once"
  | "timeout-always"
  | "fail"
  | "malformed"
  | "fabricated-quote"
  | "missing-judgement"
  | "string-judgement"
  | "missing-dimension"
  | "invalid-dimension-status"
  | "duplicate-dimension";

let root = "";
let upstream: Server;
let upstreamBase = "";
let requests: UpstreamRequest[] = [];
let mode: UpstreamMode = "review";
let gate: Promise<void> | undefined;
let releaseGate: (() => void) | undefined;

function reviewJson(quoteChapterOne = "第1章原文第一句。") {
  return JSON.stringify({
    shouldSubmitNow: false,
    summary: "开篇事件明确，但叙述口吻在口语和书面语之间来回切换，建议先统一再投稿。",
    reasons: [
      "首章很快进入冲突，系统卖点也及时兑现。",
      "后续章节的转述口吻与首章不一致，影响代入。",
    ],
    dimensions: [
      { key: "clarity", status: "ok", comment: "主线事件能跟上。" },
      { key: "style_consistency", status: "weak", comment: "正式叙述和口语混用。" },
      { key: "immersion", status: "ok", comment: "主角处境有压力。" },
      { key: "character_voice", status: "weak", comment: "配角对白辨识度有限。" },
      { key: "selling_point", status: "strong", comment: "系统卖点很快落地。" },
      { key: "read_on", status: "ok", comment: "章末留下继续读的理由。" },
    ],
    evidence: [
      { chapter: 1, quote: quoteChapterOne, comment: "开篇直接进入冲突。" },
      { chapter: 1, quote: "第1章原文第二句。", comment: "判断句口吻偏向说明文。" },
    ],
    priorityFixes: [
      { priority: 1, title: "统一叙述口吻", action: "把解释性长句改成与首章一致的短句叙述。" },
      { priority: 2, title: "加强角色辨识", action: "给配角补一个固定说话习惯或动作。" },
    ],
  });
}

async function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

beforeEach(async () => {
  requests = [];
  mode = "review";
  gate = undefined;
  releaseGate = undefined;
  root = await mkdtemp(join(tmpdir(), "inkos-editor-review-"));
  upstream = createServer(async (req, res) => {
    const raw = await readBody(req);
    const body = JSON.parse(raw) as UpstreamRequest["body"];
    requests.push({ url: req.url ?? "", authorization: req.headers.authorization, body });
    if (gate) await gate;
    if (req.url === "/v1/responses") {
      const timeout = mode === "timeout-always" || (mode === "timeout-once" && requests.length === 1);
      const events = [
        { type: "response.output_item.added", item: { type: "message", content: [] } },
        { type: "response.content_part.added", part: { type: "output_text", text: "" } },
        { type: "response.output_text.delta", delta: timeout ? "{" : reviewJson() },
        timeout
          ? { type: "error", code: "stream_timeout", message: "Upstream response stream timed out" }
          : { type: "response.completed", response: { status: "completed" } },
      ];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      return;
    }
    if (mode === "fail") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "fixture model unavailable" } }));
      return;
    }
    const content = (() => {
      if (mode === "malformed") return "这不是可解析的审稿结果";
      if (mode === "fabricated-quote") return reviewJson("原文里根本没有这句话。");
      const base = JSON.parse(reviewJson()) as Record<string, unknown>;
      if (mode === "missing-judgement") {
        delete base.shouldSubmitNow;
        return JSON.stringify(base);
      }
      if (mode === "string-judgement") return JSON.stringify({ ...base, shouldSubmitNow: "false" });
      if (mode === "missing-dimension") {
        base.dimensions = (base.dimensions as unknown[]).slice(0, -1);
        return JSON.stringify(base);
      }
      if (mode === "invalid-dimension-status") {
        const dimensions = base.dimensions as Array<Record<string, unknown>>;
        dimensions[0] = { ...dimensions[0], status: "great" };
        return JSON.stringify(base);
      }
      if (mode === "duplicate-dimension") {
        const dimensions = base.dimensions as Array<Record<string, unknown>>;
        dimensions[1] = { ...dimensions[1], key: dimensions[0]!.key };
        return JSON.stringify(base);
      }
      return JSON.stringify(base);
    })();
    if (body.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const half = Math.floor(content.length / 2);
      for (const delta of [content.slice(0, half), content.slice(half)]) {
        res.write(`data: ${JSON.stringify({
          id: "fixture-stream",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: delta }, finish_reason: null }],
        })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({
        id: "fixture-stream",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "fixture-completion",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
    }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("test upstream did not bind a port");
  upstreamBase = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  releaseGate?.();
  upstream.closeAllConnections();
  if (upstream.listening) {
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
  }
  await rm(root, { recursive: true, force: true });
});

async function writeProjectConfig(language: "zh" | "en" = "zh", stream = true, apiFormat: "chat" | "responses" = "chat") {
  await writeFile(join(root, "inkos.json"), JSON.stringify({
    name: "editor-review-test",
    version: "0.1.0",
    language,
    modelOverrides: apiFormat === "responses"
      ? { [AGENT_ID]: { service: "custom:Fixture", model: "editor-review-model", reasoningEffort: "medium" } }
      : undefined,
    llm: {
      defaultModel: "default-review-model",
      stream,
      services: [
        {
          service: "custom",
          name: "Fixture",
          baseUrl: `${upstreamBase}/v1`,
          apiFormat,
          stream,
          models: ["default-review-model", "editor-review-model"],
        },
        {
          service: "custom",
          name: "Editor",
          baseUrl: `${upstreamBase}/editor/v1`,
          apiFormat: "chat",
          stream: false,
          models: ["editor-review-model"],
        },
      ],
    },
  }), "utf8");
  await saveSecrets(root, {
    services: {
      "custom:Fixture": { apiKey: "fixture-key" },
      "custom:Editor": { apiKey: "editor-key" },
    },
  });
}

function chapterContent(number: number, middle = "") {
  return `# 第${number}章 第${number}章标题

第${number}章原文第一句。
${middle}
第${number}章原文第二句。
`;
}

async function seedBook(bookId: string, chapters: ReadonlyArray<{ number: number; title: string; content: string; writeFile?: boolean }>, language: "zh" | "en" = "zh") {
  const source = join(root, "works", bookId, "source");
  const chaptersDir = join(source, "chapters");
  await mkdir(chaptersDir, { recursive: true });
  const initial = createInitialWorkManifestWrite({
    workId: bookId,
    title: `${bookId} title`,
    profileId: "longform-novel",
    language,
    writes: [],
  });
  await writeFile(join(root, initial.write.relativePath), initial.write.content, "utf8");
  const date = "2026-12-01T00:00:00.000Z";
  await writeFile(join(source, "book.json"), JSON.stringify({
    id: bookId,
    title: bookId === BOOK_ID ? "每天九选三" : bookId,
    platform: "番茄小说",
    genre: "玄幻/系统",
    status: "active",
    targetChapters: 480,
    chapterWordCount: 2000,
    language,
    createdAt: date,
    updatedAt: date,
  }), "utf8");
  await writeFile(join(chaptersDir, "index.json"), JSON.stringify(chapters.map((chapter) => ({
    number: chapter.number,
    title: chapter.title,
    wordCount: chapter.content.length,
    createdAt: date,
    updatedAt: date,
    observations: [],
    provenance: "generated",
  }))), "utf8");
  for (const chapter of chapters) {
    if (chapter.writeFile === false) continue;
    await writeFile(
      join(chaptersDir, `${String(chapter.number).padStart(4, "0")}_${chapter.title}.md`),
      chapter.content,
      "utf8",
    );
  }
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const output: Record<string, string> = {};
  async function visit(current: string) {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      const relative = full.slice(dir.length + 1).replaceAll("\\", "/");
      if (entry.isDirectory()) {
        output[`${relative}/`] = "<dir>";
        await visit(full);
      } else if (entry.isFile()) {
        output[relative] = (await readFile(full)).toString("base64");
      }
    }
  }
  await visit(dir);
  return output;
}

function latestPrompt(): string {
  const last = requests.at(-1);
  if (!last) throw new Error("No upstream request recorded");
  return last.body.messages.find((message) => message.role === "user")?.content ?? "";
}

describe("signing editor review API", () => {
  it("restarts a timed-out Responses stream and returns only the complete review", async () => {
    await writeProjectConfig("zh", true, "responses");
    await seedBook(BOOK_ID, [{ number: 1, title: "第一章", content: chapterContent(1) }]);
    const app = createStudioServer({} as never, root);
    mode = "timeout-once";
    const response = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.review.dimensions).toHaveLength(6);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.body).toEqual(requests[0]!.body);
  });

  it("stops after one retry and explains a persistent upstream timeout", async () => {
    await writeProjectConfig("zh", true, "responses");
    await seedBook(BOOK_ID, [{ number: 1, title: "第一章", content: chapterContent(1) }]);
    const app = createStudioServer({} as never, root);
    mode = "timeout-always";
    const response = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    const body = await response.json();
    expect(response.status).toBe(502);
    expect(body.error.message).toContain("超时");
    expect(body.error.message).not.toContain("检查模型配置");
    expect(requests).toHaveLength(2);
  });

  it("does not send a second review request after cancellation", async () => {
    await writeProjectConfig("zh", true, "responses");
    await seedBook(BOOK_ID, [{ number: 1, title: "第一章", content: chapterContent(1) }]);
    const app = createStudioServer({} as never, root);
    mode = "timeout-once";
    const controller = new AbortController();
    const pending = app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST", signal: controller.signal });
    await expect.poll(() => requests.length).toBe(1);
    controller.abort();
    const response = await pending;
    expect(response.status).toBe(499);
    expect((await response.json()).error.code).toBe("EDITOR_REVIEW_ABORTED");
    expect(requests).toHaveLength(1);
  });

  it("reads saved chapters through the default model, reports exact scope and leaves every file untouched", async () => {
    await writeProjectConfig("zh", true);
    await seedBook(BOOK_ID, [1, 2, 3, 4, 5].map((number) => ({
      number,
      title: `第${number}章标题`,
      content: chapterContent(number),
    })));
    const app = createStudioServer({} as never, root);
    const bookBefore = await snapshot(join(root, "works", BOOK_ID));
    const configBefore = await readFile(join(root, "inkos.json"), "utf8");

    const response = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    const body = await response.json();

    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.review).toMatchObject({
      shouldSubmitNow: false,
      summary: expect.stringContaining("建议先统一再投稿"),
      disclaimer: expect.stringContaining("不代表平台"),
      model: { name: "default-review-model", source: "default" },
      scope: {
        totalChapters: 5,
        focusChapterNumbers: [1, 2, 3],
        laterChapterNumbers: [4, 5],
        omittedChapterNumbers: [],
        includedChars: expect.any(Number),
        truncated: false,
      },
    });
    expect(body.review.scope.chapters).toHaveLength(5);
    expect(body.review.scope.chapters.every((chapter: { mode: string }) => chapter.mode === "full")).toBe(true);
    expect(body.review.evidence).toEqual([
      expect.objectContaining({ chapter: 1, chapterTitle: "第1章标题", verified: true }),
      expect.objectContaining({ chapter: 1, chapterTitle: "第1章标题", verified: true }),
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("/v1/chat/completions");
    expect(requests[0]!.body.model).toBe("default-review-model");
    const prompt = latestPrompt();
    expect(prompt).toContain("第1章原文第一句。");
    expect(prompt).toContain("第5章原文第一句。");
    expect(prompt).toContain("表达清晰度");
    expect(prompt).toContain("文风统一");
    expect(prompt).toContain("代入感");
    expect(prompt).toContain("人物辨识");
    expect(prompt).toContain("卖点");
    expect(prompt).toContain("追读");
    expect(prompt).toContain("不代表平台");
    const savedBook = JSON.parse(await readFile(join(root, "works", BOOK_ID, "source", "book.json"), "utf8"));
    expect(savedBook.status).toBe("active");
    expect(await snapshot(join(root, "works", BOOK_ID))).toEqual(bookBefore);
    expect(await readFile(join(root, "inkos.json"), "utf8")).toBe(configBefore);
  });

  it("uses the dedicated signing-editor route, persists it independently and falls back to default when cleared", async () => {
    await writeProjectConfig("zh", true);
    await seedBook(BOOK_ID, [{ number: 1, title: "第1章标题", content: chapterContent(1) }]);
    const app = createStudioServer({} as never, root);
    const settingsUrl = "/api/v1/project/model-overrides";
    const putJson = (overrides: Record<string, unknown>) => ({
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ overrides }),
    });

    const overrides = {
      writer: { model: "writer-model", reasoningEffort: "high" },
      [AGENT_ID]: { service: "custom:Editor", model: "editor-review-model" },
    };
    expect((await app.request(settingsUrl, putJson(overrides))).status).toBe(200);
    expect(await (await app.request(settingsUrl)).json()).toEqual({ overrides });
    const persisted = JSON.parse(await readFile(join(root, "inkos.json"), "utf8"));
    expect(persisted.modelOverrides).toEqual(overrides);

    const routed = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    const routedBody = await routed.json();
    expect(routed.status, JSON.stringify(routedBody)).toBe(200);
    expect(routedBody.review.model).toMatchObject({
      name: "editor-review-model",
      service: "custom:Editor",
      source: "override",
    });
    expect(requests.at(-1)).toMatchObject({
      url: "/editor/v1/chat/completions",
      authorization: "Bearer editor-key",
      body: { model: "editor-review-model" },
    });

    expect((await app.request(settingsUrl, putJson({ writer: overrides.writer }))).status).toBe(200);
    expect(await (await app.request(settingsUrl)).json()).toEqual({ overrides: { writer: overrides.writer } });
    const fallback = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    const fallbackBody = await fallback.json();
    expect(fallback.status, JSON.stringify(fallbackBody)).toBe(200);
    expect(fallbackBody.review.model).toMatchObject({ name: "default-review-model", source: "default" });
    expect(requests.at(-1)).toMatchObject({
      url: "/v1/chat/completions",
      body: { model: "default-review-model" },
    });
  });

  it("blocks concurrent reviews for the same book, releases the lock and allows retry after failure", async () => {
    await writeProjectConfig("zh", false);
    await seedBook(BOOK_ID, [{ number: 1, title: "第1章标题", content: chapterContent(1) }]);
    const app = createStudioServer({} as never, root);
    gate = new Promise<void>((resolve) => { releaseGate = resolve; });

    const first = app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    await expect.poll(() => requests.length).toBe(1);
    const duplicate = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: { code: "EDITOR_REVIEW_IN_PROGRESS" } });
    expect(requests).toHaveLength(1);

    releaseGate?.();
    gate = undefined;
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);

    mode = "fail";
    const failed = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    expect(failed.status).toBe(502);
    expect((await failed.json()).error.message).toContain("审稿");
    expect(requests).toHaveLength(2);

    mode = "malformed";
    const malformed = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    expect(malformed.status).toBe(502);

    mode = "fabricated-quote";
    const unverified = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    const unverifiedBody = await unverified.json();
    expect(unverified.status).toBe(200);
    expect(unverifiedBody.review.evidence[0]).toMatchObject({ verified: false });

    mode = "review";
    const retried = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    expect(retried.status).toBe(200);
  });

  it("rejects missing or invalid verdicts and dimensions, then succeeds on retry", async () => {
    await writeProjectConfig("zh", false);
    await seedBook(BOOK_ID, [{ number: 1, title: "第1章标题", content: chapterContent(1) }]);
    const app = createStudioServer({} as never, root);
    const invalidModes: UpstreamMode[] = [
      "missing-judgement",
      "string-judgement",
      "missing-dimension",
      "invalid-dimension-status",
      "duplicate-dimension",
    ];
    for (const invalidMode of invalidModes) {
      mode = invalidMode;
      const response = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
      const body = await response.json();
      expect(response.status, invalidMode + ": " + JSON.stringify(body)).toBe(502);
      expect(body.error).toMatchObject({
        code: "EDITOR_REVIEW_INVALID_OUTPUT",
        message: expect.stringContaining("重试"),
      });
    }
    mode = "review";
    const retried = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    const retriedBody = await retried.json();
    expect(retried.status, JSON.stringify(retriedBody)).toBe(200);
    expect(retriedBody.review.shouldSubmitNow).toBe(false);
    expect(retriedBody.review.dimensions).toHaveLength(6);
  });

  it("handles fewer than three chapters and returns a friendly no-manuscript error", async () => {
    await writeProjectConfig("zh", false);
    await seedBook("two-chapter-book", [1, 2].map((number) => ({
      number,
      title: `第${number}章标题`,
      content: chapterContent(number),
    })));
    const app = createStudioServer({} as never, root);

    const response = await app.request("/api/v1/books/two-chapter-book/editor-review", { method: "POST" });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.review.scope).toMatchObject({
      totalChapters: 2,
      focusChapterNumbers: [1, 2],
      laterChapterNumbers: [],
      omittedChapterNumbers: [],
    });
    expect(body.review.evidence).toHaveLength(2);

    await seedBook("empty-book", [{ number: 1, title: "空章", content: "# 第1章 空章\n\n   \n" }]);
    const before = requests.length;
    const empty = await app.request("/api/v1/books/empty-book/editor-review", { method: "POST" });
    expect(empty.status).toBe(422);
    expect(await empty.json()).toMatchObject({ error: { code: "EDITOR_REVIEW_NO_MANUSCRIPT" } });
    expect(requests.length).toBe(before);

    const missing = await app.request("/api/v1/books/no-such-book/editor-review", { method: "POST" });
    expect(missing.status).toBe(404);
    expect(requests.length).toBe(before);
  });

  it("truncates long focus chapters and reports the real included range and omissions", async () => {
    await writeProjectConfig("zh", false);
    const chapters = Array.from({ length: 12 }, (_, index) => {
      const number = index + 1;
      let middle = "";
      if (number === 1) middle = `${"甲".repeat(9500)}第一章中段省略标记${"乙".repeat(9500)}第一章结尾标记。`;
      if (number === 5) middle = `${"丙".repeat(900)}第五章中段省略标记${"丁".repeat(500)}`;
      return { number, title: `第${number}章标题`, content: chapterContent(number, middle) };
    });
    await seedBook(BOOK_ID, chapters);
    mode = "review";
    const app = createStudioServer({} as never, root);

    const response = await app.request(`/api/v1/books/${BOOK_ID}/editor-review`, { method: "POST" });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    const scope = body.review.scope;
    expect(scope.totalChapters).toBe(12);
    expect(scope.focusChapterNumbers).toEqual([1, 2, 3]);
    expect(scope.laterChapterNumbers).toHaveLength(9);
    expect(scope.omittedChapterNumbers.length).toBeGreaterThan(0);
    expect(scope.chapters.length).toBe(scope.totalChapters - scope.omittedChapterNumbers.length);
    expect(scope.chapters.length).toBeLessThan(scope.totalChapters);
    expect(scope.truncated).toBe(true);
    expect(scope.chapters.find((chapter: { number: number }) => chapter.number === 1)).toMatchObject({
      mode: "excerpt",
      totalChars: expect.any(Number),
      includedChars: expect.any(Number),
    });
    const firstScope = scope.chapters.find((chapter: { number: number }) => chapter.number === 1);
    expect(firstScope.includedChars).toBeLessThan(firstScope.totalChars);
    expect(scope.includedChars).toBeLessThanOrEqual(45600);
    const prompt = latestPrompt();
    expect(prompt).toContain("第1章原文第一句。");
    expect(prompt).not.toContain("第一章中段省略标记");
    expect(prompt).toContain("第五章中段省略标记");
    expect(prompt).toContain("第12章原文第一句。");
    const fifth = scope.chapters.find((chapter: { number: number }) => chapter.number === 5);
    expect(fifth.mode).toBe("excerpt");
    expect(fifth.includedChars).toBeLessThan(fifth.totalChars);
    expect(prompt).toContain("omittedChapters");
  });
});
