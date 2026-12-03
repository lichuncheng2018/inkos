import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { prepareWorkerMessages, type AgentContext } from "../agents/base.js";
import { ContinuityAuditor } from "../agents/continuity.js";
import { ReaderSimulatorAgent } from "../agents/reader-simulator.js";
import { ReviserAgent } from "../agents/reviser.js";
import { StateValidatorAgent } from "../agents/state-validator.js";
import { WriterAgent, type WriteChapterOutput } from "../agents/writer.js";
import { createLLMClient } from "../llm/provider.js";
import { PipelineRunner } from "../pipeline/runner.js";
import { savePersistedPlan } from "../pipeline/persisted-governed-plan.js";
import { createInitialRuntimeState } from "../state/runtime-state-store.js";
import { StateManager } from "../state/manager.js";
import { createWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";

vi.mock("../utils/proxy-fetch.js", () => ({ fetchWithProxy: vi.fn() }));

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it.each(["completed", "failed", "empty", "aborted", "draft-drift", "reader-drift", "repeated-drift"] as const)("persists only chapter-plan-compliant prose (%s)", async (deslopStatus) => {
  const root = await mkdtemp(join(tmpdir(), "inkos-reader-longform-"));
  roots.push(root);
  const id = "receipt";
  const state = new StateManager(root);
  const bookDir = state.bookDir(id);
  const now = new Date().toISOString();

  await saveWorkManifest(root, createWorkManifest({ id, title: "The Receipt", profileId: "longform-novel", language: "en" }));
  await state.saveBookConfig(id, {
    id, title: "The Receipt", genre: "Mystery", platform: "Fiction app", status: "active",
    targetChapters: 3, chapterWordCount: 10, language: "en", createdAt: now, updatedAt: now,
  });
  await mkdir(join(bookDir, "story/outline"), { recursive: true });
  await writeFile(join(bookDir, "story/outline/story_frame.md"), "A clerk hides a signed receipt.");
  await writeFile(join(bookDir, "story/outline/volume_map.md"), "The signature changes who owns the receipt.");
  await writeFile(join(bookDir, "story/book_rules.md"), "# Rules\nPreserve established facts.\n");
  await writeFile(join(bookDir, "story/book_rules.json"), JSON.stringify({ version: "2", prohibitions: [], enableFullCastTracking: false, allowedDeviations: [] }));
  await createInitialRuntimeState({ bookDir, language: "en" });
  await state.saveChapterIndex(id, []);
  await state.snapshotState(id, 0);
  await mkdir(join(bookDir, "story/runtime"), { recursive: true });
  await savePersistedPlan(bookDir, {
    intent: { chapter: 1, goal: "Show Mara deciding whether to sign." },
    memo: { chapter: 1, goal: "Show Mara deciding whether to sign.", body: "The clerk waits for her signature.", threadRefs: [] },
    intentMarkdown: "Show Mara deciding whether to sign.",
    runtimePath: "runtime/chapter-1.intent.md",
    plannerInputs: [],
    readerReviewed: true,
  });

  const order: string[] = [];
  const draft = {
    ...chapterOutput(1),
    content: "Mara signs the receipt before checking the name. The clerk seals it.",
    tokenUsage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
  };
  const deslopContent = "Before checking the name, Mara signs the receipt. The clerk seals it.";
  const readerSource = deslopStatus === "completed" ? deslopContent : draft.content;
  const revisedContent = "Mara checks the name, then signs the receipt. The clerk seals it.";
  const laterChapter = "The clerk pays Mara the balance and licenses the receipt system to ten other shops.";
  const submittedRevision = deslopStatus === "reader-drift" ? revisedContent + " " + laterChapter : revisedContent;
  const savedContent = deslopStatus === "reader-drift" ? draft.content : revisedContent;
  const offPlan = {
    code: "chapter-plan-deviation", category: "quality" as const, assessment: "issue" as const,
    summary: "The receipt must be signed here. The balance and licenses belong to the following chapter.",
    evidence: [],
  };
  const citedSpan = "Mara signs the receipt before checking the name.";
  const sceneFinding = {
    code: "procedure-displaces-scene", category: "quality" as const, assessment: "issue" as const,
    summary: "The explanation repeats the record without changing the decision.",
    evidence: [],
    sourceRefs: [{ sourceId: "chapter-1", quote: citedSpan }],
  };
  const hasSceneFinding = deslopStatus === "completed";
  const reviserEffort = deslopStatus === "completed" || deslopStatus === "failed" ? "high" : undefined;
  const writer = vi.spyOn(WriterAgent.prototype, "writeChapter").mockImplementation(async (input) => {
    order.push("writer");
    if (deslopStatus === "repeated-drift" || (deslopStatus === "draft-drift" && writer.mock.calls.length === 1)) {
      return { ...draft, content: laterChapter };
    }
    if (deslopStatus === "draft-drift") expect(input.planCorrection).toContain(offPlan.summary);
    return draft;
  });
  vi.spyOn(WriterAgent.prototype, "settleChapterState").mockImplementation(async (input) => {
    order.push("settle");
    expect(input.content).toBe(savedContent);
    return { ...draft, content: input.content, wordCount: 12 };
  });
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_bookDir, content, _chapterNumber, _genre, options) => {
    order.push("audit");
    expect(options.chapterMemo?.goal).toBe("Show Mara deciding whether to sign.");
    return {
      summary: "Reviewed the scene.",
      observations: [
        { ...sceneFinding, code: "unrelated-finding", sourceRefs: [{ sourceId: "chapter-1", quote: content.split(". ")[0] + "." }] },
        ...(hasSceneFinding && content.includes(citedSpan) ? [sceneFinding] : []),
        ...(content.includes(laterChapter) ? [offPlan] : []),
      ],
      tokenUsage: { promptTokens: 4, completionTokens: 5, totalTokens: 9 },
    };
  });
  const reader = vi.spyOn(ReaderSimulatorAgent.prototype, "simulateChapter").mockImplementation(async (input) => {
    order.push("reader");
    expect(input.chapterContent).toBe(readerSource);
    return {
      summary: "Mara's choice is clear after she checks the name.",
      observations: [{
        code: "unclear-choice",
        category: "quality",
        assessment: "issue",
        summary: "Signing before checking the name makes Mara's choice feel arbitrary.",
        evidence: [],
        sourceRefs: [{ sourceId: "chapter-1", quote: readerSource.split(". ")[0] + "." }],
      }],
      tokenUsage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
    };
  });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockImplementation(async function (this: ReviserAgent, ...args) {
    if (args[6]?.contextPackage.selectedContext.some((entry) => entry.source === "pipeline:semantic-prose-cleanup")) {
      order.push("deslop");
      expect(args[1]).toBe(draft.content);
      expect(args[2]).toBe(1);
      expect(args[5]).toBe("Mystery");
      expect(args[4]).toBe(hasSceneFinding ? "spot-fix" : "anti-detect");
      expect(args[3]).toEqual(hasSceneFinding ? [{ ...sceneFinding, evidence: [citedSpan] }] : []);
      expect(args[6]?.targetText).toBe(hasSceneFinding ? citedSpan : undefined);
      expect(args[6]).toMatchObject({ language: "en", chapterTitle: draft.title, proseChannel: "text" });
      const context = (this as unknown as { ctx: AgentContext }).ctx;
      expect(context.activatedSkills?.map(({ skill }) => skill.id)).toContain("novel-live-writing");
      expect(context.client.reasoningEffort).toBe(reviserEffort);
      const messages = await prepareWorkerMessages(context, [{ role: "user", content: args[1] }], 8192, "reviser");
      const guidance = messages.find(({ role, content }) => role === "system" && content.includes("### novel-live-writing"));
      expect(guidance?.content).toContain("#### Reference: references/diagnosis.md");
      expect(guidance?.content).toContain("#### Reference: references/banned-words.md");
      expect(args[6]?.contextPackage.selectedContext).toContainEqual(expect.objectContaining({
        source: "pipeline:semantic-prose-cleanup", protection: "protected",
      }));
      if (deslopStatus === "failed") throw new Error("deslop unavailable");
      if (deslopStatus === "aborted") throw new DOMException("Cancelled", "AbortError");
      return {
        revisedContent: hasSceneFinding ? deslopContent : "   ",
        wordCount: 13,
        tokenUsage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
      };
    }
    order.push("reviser");
    expect(args[1]).toBe(readerSource);
    expect(args[2]).toBe(1);
    expect(args[3][0]?.evidence).toContain(readerSource.split(". ")[0] + ".");
    expect(args[4]).toBe("spot-fix");
    return {
      revisedContent: submittedRevision,
      wordCount: 12,
      tokenUsage: { promptTokens: 20, completionTokens: 7, totalTokens: 27 },
    };
  });
  const validate = vi.spyOn(StateValidatorAgent.prototype, "validate").mockImplementation(async (content) => {
    order.push("validator");
    expect(content).toBe(savedContent);
    return { consistent: true, reconciliationRequired: false, observations: [] };
  });

  const client = createLLMClient({
    service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture",
    baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0,
  });
  const pipeline = new PipelineRunner({
    projectRoot: root, client, model: "fixture",
    modelOverrides: reviserEffort ? { reviser: { reasoningEffort: reviserEffort } } : undefined,
  });
  const onStage = vi.fn();
  const onChapterComplete = vi.fn();
  const writing = pipeline.writeChapters(id, 1, { startChapterNumber: 1, onStage, onChapterComplete });
  if (deslopStatus === "repeated-drift") {
    await expect(writing).rejects.toMatchObject({ code: "CHAPTER_PLAN_DEVIATION" });
    expect(order).toEqual(["writer", "audit", "writer", "audit"]);
    expect(onStage).toHaveBeenLastCalledWith(1, "review", "running");
    expect(onChapterComplete).not.toHaveBeenCalled();
    expect(await state.loadChapterIndex(id)).toEqual([]);
    expect((await readdir(join(bookDir, "chapters"))).filter((file) => file.endsWith(".md"))).toEqual([]);
    return;
  }
  if (deslopStatus === "aborted") {
    await expect(writing).rejects.toMatchObject({ name: "AbortError" });
    expect(order).toEqual(["writer", "audit", "deslop"]);
    expect(onStage).toHaveBeenLastCalledWith(1, "cleanup", "running");
    expect(onChapterComplete).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    expect(await state.loadChapterIndex(id)).toEqual([]);
    return;
  }
  const [result] = await writing;
  expect(onStage.mock.calls).toEqual([
    [1, "prepare", "running"], [1, "prepare", "completed"],
    [1, "draft", "running"], [1, "draft", "completed"],
    [1, "review", "running"], [1, "review", "completed"],
    [1, "cleanup", "running"], [1, "cleanup", deslopStatus === "completed" ? "completed" : "unavailable"],
    [1, "reader", "running"], [1, "reader", "completed"],
    [1, "final-check", "running"], [1, "final-check", deslopStatus === "reader-drift" ? "reverted" : "completed"],
    [1, "save", "running"], [1, "save", "completed"],
  ]);
  expect(onChapterComplete).toHaveBeenCalledWith(result, 1, 1);

  expect(order).toEqual([
    ...(deslopStatus === "draft-drift" ? ["writer", "audit"] : []),
    "writer", "audit", "deslop", "reader", "reviser", "audit",
    ...(deslopStatus === "reader-drift" ? [] : ["settle"]),
    "validator",
  ]);
  expect(reader).toHaveBeenCalledTimes(1);
  expect(revise).toHaveBeenCalledTimes(2);
  expect(validate).toHaveBeenCalledTimes(1);
  const usage = {
    promptTokens: (deslopStatus === "failed" ? 39 : 41) + (deslopStatus === "draft-drift" ? 5 : 0),
    completionTokens: (deslopStatus === "failed" ? 25 : 28) + (deslopStatus === "draft-drift" ? 7 : 0),
    totalTokens: (deslopStatus === "failed" ? 64 : 69) + (deslopStatus === "draft-drift" ? 12 : 0),
  };
  expect(result?.tokenUsage).toEqual(usage);
  if (deslopStatus === "reader-drift") {
    expect(result?.review.observations).toContainEqual(expect.objectContaining({ code: "unclear-choice", assessment: "observation" }));
  } else {
    expect(result?.review.observations).not.toContainEqual(expect.objectContaining({ code: "unclear-choice" }));
    expect(result?.review.observations).toContainEqual(expect.objectContaining({
      code: "unrelated-finding", sourceRefs: [expect.objectContaining({ quote: savedContent.split(". ")[0] + "." })],
    }));
  }

  const chapterFile = (await readdir(join(bookDir, "chapters"))).find((file) => file.endsWith(".md"));
  expect(chapterFile).toBeDefined();
  const saved = await readFile(join(bookDir, "chapters", chapterFile!), "utf8");
  expect(saved).toContain(savedContent);
  expect(saved).not.toContain(laterChapter);
  const [persisted] = await state.loadChapterIndex(id);
  expect(persisted?.tokenUsage).toEqual(usage);
  if (deslopStatus !== "completed") {
    expect(result?.review.observations).toContainEqual(expect.objectContaining({
      code: "deslop-unavailable", assessment: "unavailable",
    }));
    expect(persisted?.observations).toContainEqual(expect.objectContaining({
      code: "deslop-unavailable", assessment: "unavailable",
    }));
  }
  expect(persisted?.observations).toEqual(result?.review.observations);

  if (deslopStatus === "completed" || deslopStatus === "empty") {
    const modelStopped = new Error("model stopped before submitting a revision");
    revise.mockImplementationOnce(async function (this: ReviserAgent, ...args) {
      const context = (this as unknown as { ctx: AgentContext }).ctx;
      expect(args[4]).toBe("anti-detect");
      expect(context.activatedSkills?.map(({ skill }) => skill.id)).toContain("novel-live-writing");
      expect(context.client.reasoningEffort).toBe(reviserEffort);
      throw modelStopped;
    });
    await expect(pipeline.reviseDraft(id, 1, "anti-detect")).rejects.toBe(modelStopped);
  }
});

it("keeps the xuanhuan voice through automatic cleanup and explicit prose revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-xuanhuan-cleanup-"));
  roots.push(root);
  const id = "cultivation";
  const state = new StateManager(root);
  const bookDir = state.bookDir(id);
  const now = new Date().toISOString();
  await saveWorkManifest(root, createWorkManifest({ id, title: "山门", profileId: "longform-novel", language: "zh" }));
  await state.saveBookConfig(id, {
    id, title: "山门", genre: "玄幻/宗门修仙", platform: "番茄小说", status: "active",
    targetChapters: 3, chapterWordCount: 60, language: "zh", createdAt: now, updatedAt: now,
  });
  await mkdir(join(bookDir, "story/outline"), { recursive: true });
  await writeFile(join(bookDir, "story/outline/story_frame.md"), "林舟靠修炼守住山门。", "utf8");
  await writeFile(join(bookDir, "story/outline/volume_map.md"), "第一章首次挡下剑气，第二章再学反击。", "utf8");
  await writeFile(join(bookDir, "story/book_rules.md"), "# 书规\n灵力耗尽便无法御盾。\n", "utf8");
  await writeFile(join(bookDir, "story/book_rules.json"), JSON.stringify({ version: "2", prohibitions: [], enableFullCastTracking: false, allowedDeviations: [] }));
  await createInitialRuntimeState({ bookDir, language: "zh" });
  await state.saveChapterIndex(id, []);
  await state.snapshotState(id, 0);
  await mkdir(join(bookDir, "story/runtime"), { recursive: true });
  await savePersistedPlan(bookDir, {
    intent: { chapter: 1, goal: "挡住剑气，守住山门。" },
    memo: { chapter: 1, goal: "挡住剑气，守住山门。", body: "林舟用灵盾挡住一剑，灵力几乎耗尽，师弟接住他。", threadRefs: [] },
    intentMarkdown: "挡住剑气，守住山门。", runtimePath: "runtime/chapter-1.intent.md", plannerInputs: [], readerReviewed: true,
  });
  const content = '轰—\n\n剑气砸在灵盾上，林舟催动最后一缕灵力，盾面总算稳住了。\n\n师弟扶了他一把"师兄，成了！"\n\n林舟咧嘴笑了，腿还在抖，这一剑终究没劈进山门。';
  const draft = { ...chapterOutput(1), title: "守住山门", content };
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockResolvedValue(draft);
  vi.spyOn(WriterAgent.prototype, "settleChapterState").mockImplementation(async (input) => ({ ...draft, content: input.content }));
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockResolvedValue({ summary: "符合本章事件。", observations: [] });
  vi.spyOn(ReaderSimulatorAgent.prototype, "simulateChapter").mockResolvedValue({ summary: "挡住一剑的过程与反应完整。", observations: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
  vi.spyOn(StateValidatorAgent.prototype, "validate").mockResolvedValue({ consistent: true, reconciliationRequired: false, observations: [] });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter");
  const requests: Array<{ messages: Array<{ role: string; content: string }>; tools?: unknown[] }> = [];
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
  });
  const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture", baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0 });
  const pipeline = new PipelineRunner({ projectRoot: root, client, model: "fixture" });
  const [result] = await pipeline.writeChapters(id, 1);
  expect(result?.review.observations).not.toContainEqual(expect.objectContaining({ code: "deslop-unavailable" }));
  const chapterFile = (await readdir(join(bookDir, "chapters"))).find((file) => file.endsWith(".md"));
  expect(await readFile(join(bookDir, "chapters", chapterFile!), "utf8")).toContain(content);
  await pipeline.reviseDraft(id, 1, "anti-detect");
  expect(revise).toHaveBeenCalledTimes(2);
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.tools ?? []).toHaveLength(0);
    const prompt = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    expect(prompt).toContain("### inkos-ziling-style");
    expect(prompt).not.toContain("### novel-live-writing");
    expect(prompt).not.toContain("对话强制「」");
    expect(prompt).toContain("## 审稿与修订");
    expect(prompt).toContain("普通正文每段最多80字");
    expect(prompt).toContain("作品已有明确格式时沿用作品约定");
    expect(prompt).toContain("拟声词的破折号");
  }
  const cleanup = revise.mock.calls[0]?.[6]?.contextPackage.selectedContext.find((entry) => entry.source === "pipeline:semantic-prose-cleanup");
  expect(cleanup?.excerpt).not.toContain("novel-live-writing");
  expect(await readFile(join(bookDir, "chapters", chapterFile!), "utf8")).toContain(content);
});

function chapterOutput(chapterNumber: number): WriteChapterOutput {
  const summary = {
    chapter: chapterNumber,
    title: `Chapter ${chapterNumber}`,
    characters: "Mara",
    events: "Mara signs the receipt.",
    stateChanges: "The receipt is sealed.",
    hookActivity: "",
    mood: "tense",
    chapterType: "investigation",
  };
  return {
    chapterNumber,
    title: `Chapter ${chapterNumber}`,
    content: "Mara signs the receipt.",
    wordCount: 5,
    postSettlement: "",
    runtimeStateDelta: {
      chapter: chapterNumber,
      factOps: { upsert: [], expire: [] },
      hookOps: { upsert: [], mention: [], resolve: [], defer: [] },
      newHookCandidates: [],
      chapterSummary: summary,
    },
    runtimeStateSnapshot: {
      manifest: { schemaVersion: 2, language: "en", lastAppliedChapter: chapterNumber, projectionVersion: 1 },
      currentState: { chapter: chapterNumber, facts: [] },
      hooks: { hooks: [] },
      chapterSummaries: { rows: [summary] },
    },
    updatedState: "# Current State\n",
    updatedHooks: "# Pending Hooks\n",
    updatedChapterSummaries: `| ${chapterNumber} | Mara signs |`,
    runtimeStateApplied: true,
  };
}
