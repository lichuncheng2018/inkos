import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAndPersistBookSession,
  createInitialWorkManifestWrite,
  PlayStore,
  createPlayDB,
  ArchitectAgent,
  PipelineRunner,
  saveSecrets,
} from "@actalk/inkos-core";
import * as core from "@actalk/inkos-core";
import { createStudioServer } from "../api/server.js";
import { loadStudioTaskSnapshot, saveStudioTaskSnapshot } from "../api/task-store.js";

describe("Studio API mini-flows", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "inkos-studio-flow-"));
    await writeFile(join(root, "inkos.json"), JSON.stringify({
      name: "flow-project",
      version: "2.0.0",
      language: "zh",
      llm: { model: "test-model", provider: "openai" },
      notify: [],
    }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("clears an explicit service temperature without changing another service or injecting a default", async () => {
    const config = JSON.parse(await readFile(join(root, "inkos.json"), "utf8"));
    config.llm = { ...config.llm, service: "kkaiapi", temperature: 0.8, services: [
      { service: "kkaiapi", temperature: 0.8, models: ["test-model"] },
      { service: "openai", temperature: 0.2 },
    ] };
    await writeFile(join(root, "inkos.json"), JSON.stringify(config));
    const app = createStudioServer({} as never, root);
    const save = (entry: Record<string, unknown>) => app.request("/api/v1/services/config", {
      method: "PUT", headers: {"Content-Type":"application/json"},
      body: JSON.stringify({ service:"kkaiapi", services:[{service:"kkaiapi",...entry}] }),
    });
    expect((await save({models:["test-model"]})).status).toBe(200);
    expect(JSON.parse(await readFile(join(root,"inkos.json"),"utf8")).llm.temperature).toBe(0.8);
    expect((await save({temperature:null})).status).toBe(200);
    const persisted = JSON.parse(await readFile(join(root,"inkos.json"),"utf8")).llm;
    expect(persisted.temperature).toBeUndefined();
    expect(persisted.services).toEqual([
      {service:"kkaiapi",models:["test-model"]}, {service:"openai",temperature:0.2},
    ]);
    expect((await save({temperature:0})).status).toBe(200);
    expect(JSON.parse(await readFile(join(root,"inkos.json"),"utf8")).llm.temperature).toBe(0);
  });

  it("protects local API reads and mutations from untrusted browser origins while preserving native and proxy requests", async () => {
    const app = createStudioServer({} as never, root);
    const origin = "https://untrusted.example";
    for (const method of ["GET", "OPTIONS", "POST"] as const) {
      const response = await app.request("/api/v1/sessions", {
        method, headers: {Origin:origin,"Content-Type":"application/json",...(method==="OPTIONS"?{"Access-Control-Request-Method":"POST"}:{})},
        ...(method==="POST"?{body:JSON.stringify({bookId:null})}:{}),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({error:{code:"STUDIO_ORIGIN_FORBIDDEN"}});
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
    expect(await (await app.request("/api/v1/sessions")).json()).toEqual({sessions:[]});
    const rebound=await app.request("http://untrusted.example/api/v1/sessions",{headers:{Origin:"http://untrusted.example"}});
    expect(rebound.status).toBe(403);
    expect(await rebound.json()).toMatchObject({error:{code:"STUDIO_HOST_FORBIDDEN"}});
    expect((await app.request("/api/v1/sessions",{headers:{Origin:"null"}})).status).toBe(403);
    const localOrigin="http://localhost:4567";
    const created=await app.request(localOrigin+"/api/v1/sessions",{method:"POST",headers:{Origin:localOrigin,"Content-Type":"application/json"},body:JSON.stringify({bookId:null})});
    expect(created.status).toBe(200);
    expect(created.headers.get("Access-Control-Allow-Origin")).toBe(localOrigin);
    expect((await (await app.request("/api/v1/sessions")).json()).sessions).toHaveLength(1);
    const embedded=createStudioServer({} as never,root,{allowedOrigins:["https://trusted.example"]});
    const trusted=await embedded.request("/api/v1/sessions",{headers:{Origin:"https://trusted.example"}});
    expect(trusted.status).toBe(200);
    expect(trusted.headers.get("Access-Control-Allow-Origin")).toBe("https://trusted.example");
    expect((await embedded.request("/api/v1/sessions",{headers:{Origin:"https://trusted.example.evil"}})).status).toBe(403);
  });

  it("serves the same saved scene and choices to a new Work session without creating worlds on read", async () => {
    const store = new PlayStore(root);
    await store.createWorld({ id: "world", title: "Fixture", premise: "Fixture", worldContract: "", visualContract: "", mode: "guided", language: "en" });
    await store.ensureRun("world", "main");
    const db = createPlayDB(store.runDir("world", "main")); db.close?.();
    await store.saveCurrentState("world", "main", { turn: 0 });
    const presentation = { version: 1 as const, renderId: "render-1", turn: 0, sceneText: "Saved scene", suggestedActions: ["Wait", "Leave"] };
    await store.savePresentation("world", "main", presentation);
    const session = await createAndPersistBookSession(root, null, undefined, "work", { workId: "world", profileId: "interactive-world" });
    expect(session.sessionId).not.toBe(session.workId);
    const app = createStudioServer({} as never, root);
    const response = await app.request(`/api/v1/play/runs/${session.workId}/main`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ worldId: "world", mode: "guided", currentPresentation: presentation });
    expect((await app.request(`/api/v1/play/runs/${session.sessionId}/main`)).status).toBe(404);
    await expect(access(join(root, "works", session.sessionId))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("updates chapter length bounds on PUT /api/v1/books/:id", async () => {
    const initial = createInitialWorkManifestWrite({
      workId: "bounds-book", title: "Bounds", profileId: "longform-novel", language: "zh", writes: [],
    });
    await mkdir(join(root, "works", "bounds-book", "source"), { recursive: true });
    await writeFile(join(root, initial.write.relativePath), initial.write.content);
    await writeFile(join(root, "works/bounds-book/source/book.json"), JSON.stringify({
      id: "bounds-book", title: "Bounds", platform: "local", genre: "general",
      status: "active", targetChapters: 10, chapterWordCount: 3000,
      minChapterLength: 3000, maxChapterLength: 4500, language: "zh",
      createdAt: "2026-09-09T00:00:00.000Z", updatedAt: "2026-09-09T00:00:00.000Z",
    }));
    const app = createStudioServer({} as never, root);
    const ok = await app.request("/api/v1/books/bounds-book", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chapterWordCount: 2700,
        minChapterLength: 2500,
        maxChapterLength: 3500,
      }),
    });
    expect(ok.status).toBe(200);
    const saved = JSON.parse(await readFile(join(root, "works/bounds-book/source/book.json"), "utf-8"));
    expect(saved).toMatchObject({
      chapterWordCount: 2700,
      minChapterLength: 2500,
      maxChapterLength: 3500,
    });
    const bad = await app.request("/api/v1/books/bounds-book", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chapterWordCount: 2400 }),
    });
    expect(bad.status).toBe(400);
    const cleared = await app.request("/api/v1/books/bounds-book", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ minChapterLength: null, maxChapterLength: null }),
    });
    expect(cleared.status).toBe(200);
    const withoutBounds = JSON.parse(await readFile(join(root, "works/bounds-book/source/book.json"), "utf-8"));
    expect(withoutBounds.minChapterLength).toBeUndefined();
    expect(withoutBounds.maxChapterLength).toBeUndefined();
  });

  it("saves a genre without replacing the book's existing platform", async () => {
    const initial = createInitialWorkManifestWrite({
      workId: "genre-book", title: "Genre", profileId: "longform-novel", language: "zh", writes: [],
    });
    await mkdir(join(root, "works", "genre-book", "source"), { recursive: true });
    await writeFile(join(root, initial.write.relativePath), initial.write.content);
    await writeFile(join(root, "works/genre-book/source/book.json"), JSON.stringify({
      id: "genre-book", title: "Genre", platform: "other", genre: "other",
      status: "active", targetChapters: 10, chapterWordCount: 3000, language: "zh",
      createdAt: "2026-09-09T00:00:00.000Z", updatedAt: "2026-09-09T00:00:00.000Z",
    }));
    const app = createStudioServer({} as never, root);
    const put = (body: unknown) => app.request("/api/v1/books/genre-book", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });

    expect((await put({ genre: "   " })).status).toBe(400);
    expect((await put({ genre: " 玄幻/宗门 加点 " })).status).toBe(200);

    const saved = JSON.parse(await readFile(join(root, "works/genre-book/source/book.json"), "utf-8"));
    expect(saved).toMatchObject({ genre: "玄幻/宗门 加点", platform: "other" });
    const manifest = JSON.parse(await readFile(join(root, "works/genre-book/work.json"), "utf-8"));
    expect(manifest.metadata).toMatchObject({ genre: "玄幻/宗门 加点", platform: "other" });
  });

  it("saves a genre from book settings while retaining its platform in the Work manifest", async () => {
    const initial = createInitialWorkManifestWrite({
      workId: "genre-book", title: "Genre", profileId: "longform-novel", language: "zh", writes: [],
    });
    await mkdir(join(root, "works", "genre-book", "source"), { recursive: true });
    await writeFile(join(root, initial.write.relativePath), initial.write.content);
    await writeFile(join(root, "works/genre-book/source/book.json"), JSON.stringify({
      id: "genre-book", title: "Genre", platform: "other", genre: "other",
      status: "active", targetChapters: 10, chapterWordCount: 3000, language: "zh",
      createdAt: "2026-09-09T00:00:00.000Z", updatedAt: "2026-09-09T00:00:00.000Z",
    }));
    const app = createStudioServer({} as never, root);
    const put = (body: unknown) => app.request("/api/v1/books/genre-book", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });

    expect((await put({ genre: "   " })).status).toBe(400);
    expect((await put({ genre: " 玄幻/宗门 加点 " })).status).toBe(200);

    const saved = JSON.parse(await readFile(join(root, "works/genre-book/source/book.json"), "utf-8"));
    expect(saved).toMatchObject({ genre: "玄幻/宗门 加点", platform: "other" });
    const manifest = JSON.parse(await readFile(join(root, "works/genre-book/work.json"), "utf-8"));
    expect(manifest.metadata).toMatchObject({ genre: "玄幻/宗门 加点", platform: "other" });
  });

  it.each([undefined, " 起点中文网 "].flatMap((platform) =>
    ["/api/v1/books/create", "/api/v1/agent"].map((path) => ({ platform, path })),
  ))("creates a book with platform $platform through $path", async ({ platform, path }) => {
    await saveSecrets(root, { services: { openai: { apiKey: "fixture" } } });
    await writeFile(join(root, "inkos.json"), JSON.stringify({
      name: "platform-flow", version: "0.1.0", language: "zh",
      llm: { service: "openai", defaultModel: "test-model", services: [{ service: "openai", models: ["test-model"] }] },
    }));
    const foundation = vi.spyOn(ArchitectAgent.prototype, "generateFoundation").mockResolvedValue({
      storyFrame: "# 故事框架\n主角追查账本。", volumeMap: "# 第一卷\n查账。",
      roles: [{ tier: "major", name: "主角", content: "想查明账目。" }],
      bookRules: "# 本书规则\n遵循事实。",
      bookRulesData: { version: "2", prohibitions: [], enableFullCastTracking: false, allowedDeviations: [] },
      pendingHooks: "", initialHooks: [],
    });
    const app = createStudioServer({} as never, root);
    const createBook = { title: "平台测试", genre: "都市悬疑", platform };
    let body: unknown = { ...createBook, blurb: "主角追查账本。" };
    const continuation = path === "/api/v1/agent" ? vi.spyOn(core, "runAgentSession").mockResolvedValue({
      responseText: "Created.", messages: [], completion: { status: "delivered", message: "Created." },
      profileId: "longform-novel", workId: "平台测试",
    }) : undefined;
    if (path === "/api/v1/agent") {
      const sessionResponse = await app.request("/api/v1/sessions", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionKind: "chat" }),
      });
      const { session } = await sessionResponse.json() as { session: { sessionId: string } };
      body = {
        sessionId: session.sessionId, sessionKind: "chat", instruction: "主角追查账本。",
        requestedIntent: "create_book", actionSource: "button", actionPayload: { createBook },
        model: "test-model", service: "openai",
      };
    }
    const response = await app.request(path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    if (continuation) expect(continuation).toHaveBeenCalledTimes(1);
    const bookId = "平台测试";
    await vi.waitFor(async () => {
      const status = await app.request(`/api/v1/books/${bookId}/create-status`);
      expect(await status.json()).toMatchObject({ status: "ready" });
    });
    const expectedPlatform = platform?.trim() || "番茄小说";
    expect(foundation.mock.calls[0]![0].platform).toBe(expectedPlatform);
    const detail = await app.request(`/api/v1/books/${bookId}`);
    expect(await detail.json()).toMatchObject({ book: { platform: expectedPlatform } });
    const manifest = JSON.parse(await readFile(join(root, "works", bookId, "work.json"), "utf8"));
    expect(manifest.metadata.platform).toBe(expectedPlatform);
  });

  it("updates the platform through book settings and preserves it on reread", async () => {
    const source = join(root, "works/platform-book/source");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "book.json"), JSON.stringify({
      id: "platform-book", title: "Platform", platform: "番茄小说", genre: "玄幻",
      status: "active", targetChapters: 10, chapterWordCount: 3000, language: "zh",
      createdAt: "2026-09-09T00:00:00.000Z", updatedAt: "2026-09-09T00:00:00.000Z",
    }));
    const app = createStudioServer({} as never, root);
    const put = (platform: unknown) => app.request("/api/v1/books/platform-book", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ platform }),
    });
    for (const platform of [" ", null, 123]) expect((await put(platform)).status).toBe(400);
    const response = await put(" 起点中文网 ");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ book: { platform: "起点中文网" } });
    expect(JSON.parse(await readFile(join(source, "book.json"), "utf8")).platform).toBe("起点中文网");
    const manifest = JSON.parse(await readFile(join(root, "works/platform-book/work.json"), "utf8"));
    expect(manifest.metadata.platform).toBe("起点中文网");
    const reread = await app.request("/api/v1/books/platform-book");
    expect(reread.status).toBe(200);
    expect(await reread.json()).toMatchObject({ book: { platform: "起点中文网" } });
  });

  it("lists initialized books while preserving an unfinished Work in the canonical library", async () => {
    for (const id of ["ready-book", "unfinished-book"]) {
      const initial = createInitialWorkManifestWrite({
        workId: id, title: id, profileId: "longform-novel", language: "en", writes: [],
      });
      await mkdir(join(root, "works", id, "source"), { recursive: true });
      await writeFile(join(root, initial.write.relativePath), initial.write.content);
    }
    await writeFile(join(root, "works/ready-book/source/book.json"), JSON.stringify({
      id: "ready-book", title: "Ready", platform: "local", genre: "mystery",
      status: "outlining", targetChapters: 3, chapterWordCount: 500, language: "en",
      createdAt: "2026-09-09T00:00:00.000Z", updatedAt: "2026-09-09T00:00:00.000Z",
    }));
    const app = createStudioServer({} as never, root);
    const response = await app.request("/api/v1/books");
    const body = await response.json() as { books: Array<{ id: string }>; incompleteWorkIds: string[] };
    const works = await (await app.request("/api/v1/works")).json() as { works: Array<{ id: string }> };
    expect(response.status).toBe(200);
    expect(body.books.map(book => book.id)).toEqual(["ready-book"]);
    expect(body.incompleteWorkIds).toEqual(["unfinished-book"]);
    expect(works.works.map(work => work.id).sort()).toEqual(["ready-book", "unfinished-book"]);
  });

  it("uses the Chinese book title as the export download filename", async () => {
    const id = "night-voyage";
    const title = "《夜航》/作者's 版本 (修订)";
    const createdAt = "2026-09-09T00:00:00.000Z";
    const source = join(root, "works", id, "source");
    const chapters = join(source, "chapters");
    await mkdir(chapters, { recursive: true });
    await writeFile(join(source, "book.json"), JSON.stringify({
      id, title, platform: "local", genre: "mystery", status: "active",
      targetChapters: 3, chapterWordCount: 500, language: "zh", createdAt, updatedAt: createdAt,
    }));
    await writeFile(join(chapters, "index.json"), JSON.stringify([{
      number: 1, title: "启航", wordCount: 8, observations: [], provenance: "imported",
      createdAt, updatedAt: createdAt,
    }]));
    await writeFile(join(chapters, "0001_启航.md"), "# 第1章 启航\n\n船离开了港口。\n", "utf8");
    const app = createStudioServer({} as never, root);

    for (const format of ["txt", "md", "epub"]) {
      const response = await app.request(`/api/v1/books/${id}/export?format=${format}`);
      expect(response.status).toBe(200);
      const disposition = response.headers.get("Content-Disposition");
      expect(disposition).toContain("filename*=UTF-8''");
      const encodedName = disposition?.match(/filename\*=UTF-8''([^'()*]+)$/)?.[1];
      expect(decodeURIComponent(encodedName ?? "")).toBe(`《夜航》_作者's 版本 (修订).${format}`);
      if (format === "txt") expect(await response.text()).toContain("船离开了港口。");
    }
  });

  it("exposes canonical Works and their accepted artifacts", async () => {
    const initial = createInitialWorkManifestWrite({
      workId: "night-script",
      title: "Night Script",
      profileId: "script",
      language: "en",
      writes: [{ relativePath: "works/night-script/source/script.md", content: "# Night Script\n" }],
    });
    await mkdir(join(root, "works", "night-script", "source"), { recursive: true });
    await writeFile(join(root, "works", "night-script", "source", "script.md"), "# Night Script\n");
    await writeFile(join(root, initial.write.relativePath), initial.write.content);
    const app = createStudioServer({} as never, root);

    const list = await app.request("/api/v1/works");
    const detail = await app.request("/api/v1/works/night-script");
    const listBody = await list.json() as { works: Array<{ id: string; profileId: string }> };
    const detailBody = await detail.json() as { work: { id: string; artifacts: unknown[] } };

    expect({
      listStatus: list.status,
      detailStatus: detail.status,
      works: listBody.works.map((work) => [work.id, work.profileId]),
      artifactCount: detailBody.work.artifacts.length,
    }).toEqual({
      listStatus: 200,
      detailStatus: 200,
      works: [["night-script", "script"]],
      artifactCount: 1,
    });
  });

  it("takes a translation upload through creation, inspection, and export", async () => {
    const app = createStudioServer({} as never, root);
    const source = "# 第一章 雨夜\n\n雨水落在旧码头。\n";
    const upload = await app.request("/api/v1/translations/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "source.md",
        dataUrl: `data:text/markdown;base64,${Buffer.from(source).toString("base64")}`,
      }),
    });
    const uploaded = await upload.json() as { storedPath: string };
    const create = await app.request("/api/v1/translations/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filePath: uploaded.storedPath,
        sourceLanguage: "zh",
        targetLanguage: "en",
        title: "Rain Translation",
      }),
    });
    const created = await create.json() as { projectId: string; manifest: { chapters: unknown[] } };
    const list = await app.request("/api/v1/translations");
    const listBody = await list.json() as { translations: Array<{ projectId: string }> };
    const detail = await app.request(`/api/v1/translations/${created.projectId}`);
    const detailBody = await detail.json() as { manifest: { id: string } };
    const exported = await app.request(`/api/v1/translations/${created.projectId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "md" }),
    });
    const exportBody = await exported.json() as { outputPath: string; chaptersExported: number };

    expect({
      statuses: [upload.status, create.status, list.status, detail.status, exported.status],
      projectId: detailBody.manifest.id,
      listedIds: listBody.translations.map((item) => item.projectId),
      sourceChapters: created.manifest.chapters.length,
      exportedChapters: exportBody.chaptersExported,
    }).toEqual({
      statuses: [200, 200, 200, 200, 200],
      projectId: created.projectId,
      listedIds: [created.projectId],
      sourceChapters: 1,
      exportedChapters: 1,
    });
    await expect(access(exportBody.outputPath)).resolves.toBeUndefined();
    expect((await readFile(exportBody.outputPath)).byteLength).toBeGreaterThan(0);
  });

  it("streams chapter stages from the confirmed write action and restores them after an interruption", async () => {
    const bookId = "progress-book";
    await saveSecrets(root, { services: { openai: { apiKey: "fixture" } } });
    await writeFile(join(root, "inkos.json"), JSON.stringify({
      name: "chapter-progress-flow", version: "0.1.0", language: "zh",
      llm: { service: "openai", defaultModel: "test-model", services: [{ service: "openai", models: ["test-model"] }] },
    }));
    const initial = createInitialWorkManifestWrite({
      workId: bookId, title: "Progress", profileId: "longform-novel", language: "zh", writes: [],
    });
    await mkdir(join(root, "works", bookId, "source"), { recursive: true });
    await writeFile(join(root, initial.write.relativePath), initial.write.content);
    const { sessionId } = await createAndPersistBookSession(root, bookId, undefined, "book");
    let interrupt!: () => void;
    const waitForFailure = new Promise<void>((resolve) => { interrupt = resolve; });
    vi.spyOn(PipelineRunner.prototype, "writeChapters").mockImplementation(async (_bookId, _count, options) => {
      options?.onStage?.(1, "review", "completed");
      options?.onStage?.(1, "cleanup", "running");
      await waitForFailure;
      throw new Error("Fixture interruption");
    });
    const app = createStudioServer({} as never, root);
    const sse = await app.request(`/api/v1/events?sessionId=${sessionId}`);
    const reader = sse.body!.pipeThrough(new TextDecoderStream()).getReader();
    const run = Promise.resolve(app.request("/api/v1/agent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, activeBookId: bookId, instruction: "写下一章", actionSource: "quick-action", requestedIntent: "write_next", model: "test-model", service: "openai" }),
    }));
    const chapterProduction = {
      startChapterNumber: 1, requestedCount: 1, completedCount: 0,
      chapters: [{ chapterNumber: 1, stages: { review: "completed", cleanup: "running" } }],
    };
    try {
      await Promise.race([
        vi.waitFor(async () => {
          expect((await loadStudioTaskSnapshot(root, sessionId))?.execution.details).toEqual({ chapterProduction });
        }),
        run.then(async (response) => { throw new Error(`Write action ended before reporting progress: ${await response.text()}`); }),
      ]);
      let events = "";
      while (!events.includes('"cleanup":"running"')) {
        const { value, done } = await reader.read();
        if (done) throw new Error("Chapter progress stream closed early");
        events += value;
      }
      expect(events).toContain("event: tool:progress");
    } finally {
      interrupt();
      await reader.cancel();
      await run;
    }
    expect((await run).ok).toBe(false);
    const restored = await app.request(`/api/v1/sessions/${sessionId}`);
    expect(await restored.json()).toMatchObject({ task: { execution: { status: "error", details: { chapterProduction } } } });
  });

  it("turns a server-interrupted task snapshot into a terminal session result", async () => {
    const sessionId = "flow-session";
    await createAndPersistBookSession(root, null, sessionId, "short");
    await saveStudioTaskSnapshot(root, {
      version: 1,
      sessionId,
      requestedIntent: "short_run",
      updatedAt: 20,
      execution: {
        id: "short-task",
        tool: "short-fiction__short_fiction_run",
        label: "Short production",
        status: "running",
        startedAt: 10,
      },
    });
    const app = createStudioServer({} as never, root);

    const response = await app.request(`/api/v1/sessions/${sessionId}`);
    const body = await response.json() as { task: { execution: { status: string; completedAt?: number } } };
    const persisted = await loadStudioTaskSnapshot(root, sessionId);

    expect({
      responseStatus: response.status,
      responseTask: body.task.execution.status,
      persistedTask: persisted?.execution.status,
      completed: typeof body.task.execution.completedAt === "number",
    }).toEqual({
      responseStatus: 200,
      responseTask: "error",
      persistedTask: "error",
      completed: true,
    });
  });
});
