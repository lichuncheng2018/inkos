import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WriterAgent } from "../agents/writer.js";
import { createWriteChaptersTool, resolveWriteNextToolParameters } from "../harness/tools/longform-production.js";
import { createWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { loadPersistedPlan, savePersistedPlan } from "../pipeline/persisted-governed-plan.js";
import { createLLMClient } from "../llm/provider.js";
import { PipelineRunner } from "../pipeline/runner.js";
import { StateManager } from "../state/manager.js";
import { createInitialRuntimeState } from "../state/runtime-state-store.js";

const draft = {
  goal: "Mara sees the receipt.",
  body: "## Scenes\n### Play out | shop | Mara\n- Mara sorts the shelves.\n- A stranger sets the receipt on the counter.\n\n## Notes\n- FUTURE_NOTE\n",
  threadRefs: [],
};
const revised = {
  ...draft,
  goal: "Mara recognizes the missing receipt.",
  body: "## Scenes\n### Play out | shop | Mara\n- A stranger sets the receipt on the counter.\n- Mara recognizes the signature.\n\n## Notes\n- The receipt stays on the counter.\n",
};
const problem = {
  code: "opening-delayed",
  assessment: "issue",
  summary: "Open with the stranger setting the receipt on the counter, then pass over shelf sorting.",
  sourceRefs: [{ sourceId: "chapter-1-plan", startLine: 3, endLine: 4 }],
};

it.each(["reorder", "opening-choice", "legacy-cache", "review-fails", "replan-fails"] as const)("reviews the plan before writing (%s)", async (scenario) => {
  const root = await mkdtemp(join(tmpdir(), "inkos-plan-review-"));
  const id = "receipt";
  const state = new StateManager(root);
  const bookDir = state.bookDir(id);
  const runtimeDir = join(bookDir, "story", "runtime");
  const calls: { tool: string; model: string; messages: string }[] = [];
  const cached = scenario === "legacy-cache";
  const openingChoice = scenario === "opening-choice";
  const wantsReorder = scenario === "reorder" || scenario === "replan-fails" || openingChoice;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const tool = body.tools?.[0]?.function?.name as string;
    const review = tool === "submit_chapter_plan_review";
    const replan = tool === "submit_chapter_memo" && calls.some((call) => call.tool === "submit_chapter_plan_review");
    calls.push({ tool, model: body.model, messages: JSON.stringify(body.messages) });
    if ((review && scenario === "review-fails") || (replan && scenario === "replan-fails")) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Fixture unavailable" } }));
      return;
    }
    const result = review
      ? {
          summary: wantsReorder ? "Move the receipt forward." : "The scene works.",
          openingLine: 3,
          premiseOpeningLine: openingChoice ? 4 : null,
          capacity: { status: "enough", reason: "The discovery and its consequence fit this chapter." },
          observations: wantsReorder && !openingChoice ? [problem] : [],
        }
      : replan ? revised : draft;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
      id: `fixture-${calls.length}`, type: "function", function: { name: tool, arguments: JSON.stringify(result) },
    }] } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const now = new Date().toISOString();
    await saveWorkManifest(root, createWorkManifest({ id, title: "The Receipt", profileId: "longform-novel", language: "en" }));
    await state.saveBookConfig(id, {
      id, title: "The Receipt", genre: "Mystery", platform: "other", status: "active",
      targetChapters: 4, chapterWordCount: 1000, language: "en", createdAt: now, updatedAt: now,
    });
    await mkdir(join(bookDir, "story", "outline"), { recursive: true });
    await mkdir(runtimeDir, { recursive: true });
    const files = {
      "outline/story_frame.md": "# Story\nThe signature will matter.",
      "outline/volume_map.md": "# Volume One\nChapter 1: Mara finds the receipt.\nChapter 2: Mara returns the receipt.",
      "book_rules.md": "# Rules\nOnly Mara can recognize the signature.",
      "book_rules.json": JSON.stringify({ version: "2", prohibitions: [], enableFullCastTracking: false, allowedDeviations: [] }),
      "author_intent.md": "# Author Intent\nPRIVATE_AUTHOR_DIRECTION",
      ...(scenario === "reorder" ? { "texture_bank.md": "## Prices\n- LEGACY_PRICE_DETAIL\n" } : {}),
    };
    await Promise.all(Object.entries(files).map(([file, body]) => writeFile(join(bookDir, "story", file), body, "utf8")));
    await createInitialRuntimeState({ bookDir, language: "en" });
    await state.saveChapterIndex(id, []);
    if (cached) {
      await savePersistedPlan(bookDir, {
        memo: { chapter: 1, ...draft }, intent: { chapter: 1, goal: draft.goal },
        intentMarkdown: draft.body, plannerInputs: [], runtimePath: join(runtimeDir, "chapter-0001.intent.md"),
      });
      await writeFile(join(runtimeDir, "chapter-0001.intent.md"), draft.body, "utf8");
    }
    const client = createLLMClient({
      service: "custom", provider: "openai", configSource: "studio", model: "planner-fixture", apiKey: "fixture",
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, apiFormat: "chat",
      stream: false, thinkingBudget: 0, temperature: 0,
    });
    const runner = new PipelineRunner({
      projectRoot: root, client, model: "planner-fixture", modelOverrides: {
        "reader-simulator": "reader-flash-fixture",
        ...(cached ? {} : { "chapter-plan-reviewer": "plan-reader-fixture" }),
      },
    });
    const writer = vi.spyOn(WriterAgent.prototype, "writeChapter").mockRejectedValue(new Error("Writing boundary reached"));
    const instruction = openingChoice ? "Write chapter one." : "Keep Mara in the shop.";
    const options = { startChapterNumber: 1, ...(cached ? {} : { externalContext: instruction }) };
    const writing = runner.writeChapters(id, 1, options);
    if (scenario === "review-fails") {
      await expect(writing).rejects.toMatchObject({ code: "CHAPTER_PLAN_CAPACITY_UNAVAILABLE" });
      expect(writer).not.toHaveBeenCalled();
      expect(await state.loadChapterIndex(id)).toEqual([]);
      return;
    }
    await expect(writing).rejects.toThrow("Writing boundary reached");

    const observed = calls.filter((call) => call.tool === "submit_chapter_plan_review");
    const planned = calls.filter((call) => call.tool === "submit_chapter_memo");
    for (const call of calls) {
      expect(call.messages).not.toMatch(/texture bank|LEGACY_PRICE_DETAIL/i);
    }
    expect(observed).toHaveLength(scenario === "reorder" || openingChoice ? 2 : 1);
    expect(observed[0]).toMatchObject({ model: cached ? "reader-flash-fixture" : "plan-reader-fixture" });
    expect(observed[0]!.messages).toContain("shelves");
    expect(observed[0]!.messages).toContain("FUTURE_NOTE");
    expect(observed[0]!.messages).not.toMatch(/PRIVATE_AUTHOR_DIRECTION|Keep Mara in the shop|Write chapter one\./);
    expect(planned).toHaveLength(cached ? 0 : wantsReorder ? 2 : 1);
    if (!cached) {
      expect(planned[0]!.messages).toContain("PRIVATE_AUTHOR_DIRECTION");
      expect(planned[0]!.messages).toContain("Only Mara can recognize the signature.");
      expect(planned[0]!.messages).toContain("Chapter 1: Mara finds the receipt.");
      expect(planned[0]!.messages).toContain("Events assigned to other chapters inform continuity and foreshadowing only.");
    }
    if (wantsReorder) {
      expect(planned[1]!.messages).toContain(openingChoice ? "Open on the action at line 4" : problem.summary);
      expect(planned[1]!.messages).toContain(instruction);
    }

    const expected = scenario === "reorder" || openingChoice ? revised : draft;
    const stored = await loadPersistedPlan(bookDir, 1);
    expect(writer).toHaveBeenCalledOnce();
    expect(writer.mock.calls[0]?.[0].chapterMemo?.body).toBe(expected.body);
    expect(stored?.memo.body).toBe(expected.body);
    expect(stored?.plannerInputs).not.toContain("story/texture_bank.md");
    expect(stored?.intentMarkdown).toContain(expected.goal === draft.goal && cached ? "Mara sorts the shelves." : expected.goal);
    expect(stored?.readerReviewed).toBe(true);
    if (scenario === "reorder" || openingChoice || cached) {
      const requestCount = calls.length;
      if (!cached) {
        await expect(runner.writeChapters(id, 1, options)).rejects.toThrow("Writing boundary reached");
        expect(calls).toHaveLength(requestCount);
      }
      const parameters = await resolveWriteNextToolParameters({ projectRoot: root, bookId: id, instruction: "写下一章" });
      await expect(createWriteChaptersTool(runner, id).execute("write-next", parameters)).rejects.toThrow("Writing boundary reached");
      expect(calls).toHaveLength(requestCount);
      if (!cached) {
        await expect(runner.writeChapters(id, 1, { ...options, externalContext: "Keep Mara's receipt in sight." }))
          .rejects.toThrow("Writing boundary reached");
        expect(calls.slice(requestCount).find((call) => call.tool === "submit_chapter_memo")?.messages)
          .toContain("Keep Mara's receipt in sight.");
      }
    }
    expect(await readFile(join(bookDir, "chapters", "index.json"), "utf8")).toBe("[]");
  } finally {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
