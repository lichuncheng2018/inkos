import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareWorkerMessages, type AgentContext } from "../agents/base.js";
import { CHAPTER_CAUSALITY, CHAPTER_STRUCTURE_ISSUE, SCENE_STRUCTURE_ISSUE, ContinuityAuditor } from "../agents/continuity.js";
import { ChapterPlanReviewerAgent } from "../agents/chapter-plan-reviewer.js";
import { ComposerAgent } from "../agents/composer.js";
import { PlannerAgent } from "../agents/planner.js";
import { ReaderSimulatorAgent } from "../agents/reader-simulator.js";
import { ReviserAgent } from "../agents/reviser.js";
import { SourceLocatorAgent } from "../agents/source-locator.js";
import { StateValidatorAgent } from "../agents/state-validator.js";
import { WriterAgent, type WriteChapterOutput } from "../agents/writer.js";
import { createLLMClient } from "../llm/provider.js";
import { PipelineRunner } from "../pipeline/runner.js";
import { savePersistedPlan } from "../pipeline/persisted-governed-plan.js";
import { createInitialRuntimeState } from "../state/runtime-state-store.js";
import { StateManager } from "../state/manager.js";
import { createWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { withExecutionEvidence } from "../harness/execution-evidence.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { chapterOpeningHash } from "../utils/chapter-opening.js";
import * as openingReviewModule from "../pipeline/opening-review.js";
import type { OpeningReview } from "../pipeline/opening-review.js";
import { listChapterVersions } from "../state/chapter-workspace.js";

vi.mock("../utils/proxy-fetch.js", () => ({ fetchWithProxy: vi.fn() }));

const roots: string[] = [];

async function createRunnerWork(options: { readonly persistedPlan?: boolean; readonly target?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "inkos-reader-longform-"));
  roots.push(root);
  const id = "receipt";
  const state = new StateManager(root);
  const bookDir = state.bookDir(id);
  const now = new Date().toISOString();
  const book = {
    id, title: "The Receipt", genre: "Mystery", platform: "Fiction app", status: "active" as const,
    targetChapters: 3, chapterWordCount: 10, minChapterLength: 1, maxChapterLength: 30,
    language: "en" as const, createdAt: now, updatedAt: now,
  };

  await saveWorkManifest(root, createWorkManifest({ id, title: "The Receipt", profileId: "longform-novel", language: "en" }));
  await state.saveBookConfig(id, book);
  await mkdir(join(bookDir, "story/outline"), { recursive: true });
  await mkdir(join(bookDir, "story/runtime"), { recursive: true });
  await writeFile(join(bookDir, "story/outline/story_frame.md"), "A clerk hides a signed receipt.");
  await writeFile(join(bookDir, "story/outline/volume_map.md"), "The signature changes who owns the receipt.");
  await writeFile(join(bookDir, "story/book_rules.md"), "# Rules\nPreserve established facts.\n");
  await writeFile(join(bookDir, "story/book_rules.json"), JSON.stringify({ version: "2", prohibitions: [], enableFullCastTracking: false, allowedDeviations: [] }));
  await writeFile(join(bookDir, "story/texture_bank.md"), "");
  await createInitialRuntimeState({ bookDir, language: "en" });
  await state.saveChapterIndex(id, []);
  await state.snapshotState(id, 0);

  if (options.persistedPlan) {
    await savePersistedPlan(bookDir, {
      intent: { chapter: 1, goal: "Show Mara deciding whether to sign." },
      memo: {
        chapter: 1, goal: "Show Mara deciding whether to sign.",
        body: "### Played out | The station | Mara | about 6 words\n- The clerk waits for her signature.",
        threadRefs: [],
      },
      intentMarkdown: "Show Mara deciding whether to sign.",
      runtimePath: "runtime/chapter-1.intent.md",
      plannerInputs: [],
      readerReviewed: true,
      capacity: { status: "enough", reason: "The decision can carry this chapter." },
    }, { target: options.target ?? 10, countingMode: "en_words", minChapterLength: 1, maxChapterLength: 30 });
  }
  return { root, id, state, bookDir, book };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// Chapter one is blind-reviewed as a complete chapter by default; individual tests override this.
beforeEach(() => {
  vi.spyOn(openingReviewModule, "reviewChapterOpening")
    .mockImplementation(async (_ctx, content) => openingReview(content, "pass"));
});

it.each(["completed", "failed", "empty", "aborted", "draft-drift", "reader-drift", "repeated-drift"] as const)("persists only chapter-plan-compliant prose (%s)", async (deslopStatus) => {
  const { root, id, state, bookDir, book } = await createRunnerWork({ persistedPlan: true, target: 12 });

  const order: string[] = [];
  const citedSpan = "Mara signs the receipt before checking the name.";
  const draft = {
    ...chapterOutput(1),
    content: `${citedSpan}\n\nThe clerk seals it.`,
    tokenUsage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
  };
  const deslopContent = "Before checking the name, Mara signs the receipt.\n\nThe clerk seals it.";
  const readerSource = deslopStatus === "completed" ? deslopContent : draft.content;
  const readerQuote = readerSource.split("\n")[0]!;
  const revisedContent = "Mara checks the name, then signs the receipt. The clerk seals it.";
  const laterChapter = "The clerk pays Mara the balance and licenses the receipt system to ten other shops.";
  const submittedRevision = deslopStatus === "reader-drift" ? revisedContent + " " + laterChapter : revisedContent;
  const savedContent = deslopStatus === "reader-drift" ? draft.content : revisedContent;
  const offPlan = {
    code: "chapter-plan-deviation", category: "quality" as const, assessment: "issue" as const,
    summary: "The receipt must be signed here. The balance and licenses belong to the following chapter.",
    evidence: [],
  };
  const sceneFinding = {
    code: "procedure-displaces-scene", category: "quality" as const, assessment: "issue" as const,
    summary: "The explanation repeats the record without changing the decision.",
    evidence: [],
    sourceRefs: [{ sourceId: "chapter-1", quote: citedSpan }],
  };
  const hasSceneFinding = ["completed", "failed", "empty", "aborted"].includes(deslopStatus);
  const reviserEffort = deslopStatus === "completed" || deslopStatus === "failed" ? "high" : undefined;
  const writer = vi.spyOn(WriterAgent.prototype, "writeChapter").mockImplementation(async (input) => {
    order.push("writer");
    expect(input.lengthSpec).toMatchObject({ target: 12, countingMode: "en_words", minChapterLength: 1, maxChapterLength: 30 });
    expect(input.chapterMemo.body).toBe("### Played out | The station | Mara | about 6 words\n- The clerk waits for her signature.");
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
        sourceRefs: [{ sourceId: "chapter-1", quote: readerQuote }],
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
      expect(args[4]).toBe("spot-fix");
      expect(args[3]).toEqual([{ ...sceneFinding, evidence: [citedSpan] }]);
      expect(args[6]?.revisionPlan?.targetLines).toEqual([{ startLine: 1, endLine: 1 }]);
      expect(args[6]).toMatchObject({ language: "en", chapterTitle: draft.title, proseChannel: "text" });
      const context = (this as unknown as { ctx: AgentContext }).ctx;
      expect(context.client.reasoningEffort).toBe(reviserEffort);
      const messages = await prepareWorkerMessages(context, [{ role: "user", content: args[1] }], 8192, "reviser");
      const guidance = messages.find(({ role, content }) => role === "system" && content.includes("### inkos-long-writing"));
      expect(guidance?.content).not.toContain("### novel-live-writing");
      expect(args[6]?.contextPackage.selectedContext).toContainEqual(expect.objectContaining({
        source: "pipeline:semantic-prose-cleanup", protection: "protected",
      }));
      if (deslopStatus === "failed") throw new Error("deslop unavailable");
      if (deslopStatus === "aborted") throw new DOMException("Cancelled", "AbortError");
      return {
        revisedContent: deslopStatus === "empty" ? "   " : deslopContent,
        wordCount: 13,
        tokenUsage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
      };
    }
    order.push("reviser");
    expect(args[1]).toBe(readerSource);
    expect(args[2]).toBe(1);
    expect(args[3][0]?.evidence).toContain(readerQuote);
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
  const planner = vi.spyOn(PlannerAgent.prototype, "planChapter").mockRejectedValue(new Error("saved plan should be reused"));
  const onStage = vi.fn();
  const onChapterComplete = vi.fn();
  const writing = pipeline.writeChapters(id, 1, { startChapterNumber: 1, wordCount: 12, onStage, onChapterComplete });
  if (deslopStatus === "repeated-drift") {
    await expect(writing).rejects.toMatchObject({ code: "CHAPTER_PLAN_DEVIATION", candidatePreserved: true });
    expect(order).toEqual(["writer", "audit", "writer", "audit"]);
    expect(onStage).toHaveBeenLastCalledWith(1, "draft-revision", "completed");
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
    [1, "review", "running"],
    ...(deslopStatus === "draft-drift" ? [[1, "draft-revision", "running"], [1, "draft-revision", "completed"]] as const : []),
    [1, "review", "completed"],
    [1, "cleanup", "running"], [1, "cleanup", deslopStatus === "completed" ? "completed" : hasSceneFinding ? "unavailable" : "unchanged"],
    [1, "reader", "running"], [1, "reader", "completed"],
    [1, "final-check", "running"], [1, "final-check", deslopStatus === "reader-drift" ? "reverted" : "completed"],
    [1, "opening-check", "running"], [1, "opening-check", "completed"],
    [1, "save", "running"], [1, "save", "completed"],
  ]);
  expect(onChapterComplete).toHaveBeenCalledWith(result, 1, 1);
  expect(planner).not.toHaveBeenCalled();

  expect(order).toEqual([
    ...(deslopStatus === "draft-drift" ? ["writer", "audit"] : []),
    "writer", "audit", ...(hasSceneFinding ? ["deslop"] : []), "reader", "reviser", "audit",
    ...(deslopStatus === "reader-drift" ? [] : ["settle"]),
    "validator",
  ]);
  expect(reader).toHaveBeenCalledTimes(1);
  expect(revise).toHaveBeenCalledTimes(hasSceneFinding ? 2 : 1);
  expect(validate).toHaveBeenCalledTimes(1);
  const usage = {
    promptTokens: (deslopStatus === "completed" || deslopStatus === "empty" ? 41 : 39) + (deslopStatus === "draft-drift" ? 5 : 0),
    completionTokens: (deslopStatus === "completed" || deslopStatus === "empty" ? 28 : 25) + (deslopStatus === "draft-drift" ? 7 : 0),
    totalTokens: (deslopStatus === "completed" || deslopStatus === "empty" ? 69 : 64) + (deslopStatus === "draft-drift" ? 12 : 0),
  };
  expect(result?.tokenUsage).toEqual(usage);
  expect(result?.review.observations).not.toContainEqual(expect.objectContaining({ code: "unclear-choice" }));
  expect(result?.review.observations).toContainEqual(expect.objectContaining({
    code: "unrelated-finding", sourceRefs: [expect.objectContaining({ quote: savedContent.split(". ")[0] + "." })],
  }));
  if (deslopStatus === "reader-drift") {
    expect(result?.review.observations).toContainEqual(expect.objectContaining({ code: "chapter-plan-revision-rejected" }));
  }

  const chapterFile = (await readdir(join(bookDir, "chapters"))).find((file) => file.endsWith(".md"));
  expect(chapterFile).toBeDefined();
  const saved = await readFile(join(bookDir, "chapters", chapterFile!), "utf8");
  expect(saved).toContain(savedContent);
  expect(saved).not.toContain(laterChapter);
  const [persisted] = await state.loadChapterIndex(id);
  expect(persisted?.tokenUsage).toEqual(usage);
  if (deslopStatus === "failed" || deslopStatus === "empty") {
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

it.each([true, false])("rewrites a rejected candidate before reviewing it again (corrected: %s)", async (corrected) => {
  const { root, id, state, bookDir } = await createRunnerWork({ persistedPlan: true });
  const oldContent = "Mara signs the receipt before checking the name.";
  const newContent = corrected ? "Mara checks the name, then signs the receipt." : oldContent;
  const feedback = "Mara must check the name before signing the receipt.";
  const creativeRequests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    const tool = request.tools?.[0]?.function.name;
    if (!tool) {
      creativeRequests.push(request);
      const content = creativeRequests.length === 1 ? oldContent : newContent;
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: `Chapter 1: The Receipt\n\n${content}` } }] });
    }
    expect(tool).toBe("submit_runtime_state_delta");
    const args = {
      postSettlement: "Mara signs the receipt.",
      factOps: { upsert: [], expire: [] }, hookOps: { upsert: [], mention: [], resolve: [], defer: [] },
      chapterSummary: {
        title: "The Receipt", characters: "Mara", events: "Mara signs the receipt.",
        stateChanges: "", hookActivity: "", mood: "tense", chapterType: "investigation",
      },
    };
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
      id: "settle-receipt", type: "function", function: { name: tool, arguments: JSON.stringify(args) },
    }] } }] });
  });
  const audited: string[] = [];
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_dir, content) => {
    audited.push(content);
    return { summary: "Checked the signature order.", observations: content === oldContent ? [{
      code: "chapter-plan-deviation", assessment: "issue", summary: feedback, evidence: [],
    }] : [] };
  });
  vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockImplementation(async (_dir, content) => ({ revisedContent: content, wordCount: 9 }));
  vi.spyOn(ReaderSimulatorAgent.prototype, "simulateChapter").mockResolvedValue({
    summary: "Mara's decision is clear.", observations: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  });
  vi.spyOn(StateValidatorAgent.prototype, "validate").mockResolvedValue({ consistent: true, reconciliationRequired: false, observations: [] });
  const client = createLLMClient({
    service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture",
    baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0,
  });
  const pipeline = new PipelineRunner({ projectRoot: root, client, model: "fixture" });
  const writing = pipeline.writeChapters(id, 1);
  if (corrected) {
    await expect(writing).resolves.toHaveLength(1);
    const chapterFile = (await readdir(join(bookDir, "chapters"))).find((file) => file.endsWith(".md"));
    const saved = await readFile(join(bookDir, "chapters", chapterFile!), "utf8");
    expect(saved).toContain(newContent);
    expect(saved).not.toContain(oldContent);
    expect(await state.loadChapterIndex(id)).toHaveLength(1);
  } else {
    await expect(writing).rejects.toMatchObject({ code: "CHAPTER_PLAN_DEVIATION" });
    expect(await state.loadChapterIndex(id)).toEqual([]);
    expect((await readdir(join(bookDir, "chapters"))).filter((file) => file.endsWith(".md"))).toEqual([]);
  }
  expect(creativeRequests).toHaveLength(2);
  const draftPrompt = creativeRequests[0]!.messages.filter((message) => message.role === "user").map((message) => message.content).join("\n");
  expect(draftPrompt).toContain("about 6 words");
  expect(draftPrompt).toContain("The length range applies to the whole chapter");
  expect(draftPrompt).toContain("Show the assigned result landing and what it changes");
  expect(draftPrompt).toContain("End at the result or a consequential choice it opens");
  expect(draftPrompt).toContain("summarize any necessary report of an event the reader already saw");
  expect(draftPrompt).not.toContain("End on the next concrete thing this result makes available");
  const rewritePrompt = creativeRequests[1]!.messages.filter((message) => message.role === "user").map((message) => message.content).join("\n");
  expect(rewritePrompt).toContain(oldContent);
  expect(rewritePrompt).toContain(feedback);
  expect(audited).toEqual([oldContent, newContent]);
});

it("passes a per-call target from fresh planning through to the writer", async () => {
  const { root, id, bookDir } = await createRunnerWork();
  vi.spyOn(ComposerAgent.prototype, "selectTaskContext").mockImplementation(async input => ({
    chapter: input.chapterNumber,
    selectedContext: [],
  }));
  const plannedSpecs: Array<{ target: number; countingMode: string }> = [];
  vi.spyOn(PlannerAgent.prototype, "planChapterMemo").mockImplementation(async input => {
    plannedSpecs.push(input.lengthSpec);
    return { chapter: input.chapterNumber, goal: "Show Mara deciding whether to sign.", body: "An old plan estimate says six words.", threadRefs: [] };
  });
  vi.spyOn(ChapterPlanReviewerAgent.prototype, "reviewPlan").mockResolvedValue({
    feedback: "", capacity: { status: "enough", reason: "The signed receipt supports the target." },
  });
  vi.spyOn(ComposerAgent.prototype, "composeChapter").mockResolvedValue({
    contextPackage: { chapter: 1, selectedContext: [] },
    trace: { selectedSources: [], contextTiers: { protectedSources: [], compressibleSources: [] }, tokenBudget: {} },
    contextPath: "story/runtime/chapter-0001.context.md",
    tracePath: "story/runtime/chapter-0001.trace.json",
  } as never);
  let writerTarget: number | undefined;
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockImplementation(async input => {
    writerTarget = input.lengthSpec?.target;
    throw new Error("stop after capturing the fresh plan target");
  });
  const client = createLLMClient({
    service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture",
    baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0,
  });
  const pipeline = new PipelineRunner({ projectRoot: root, client, model: "fixture" });

  await expect(pipeline.writeChapters(id, 1, { wordCount: 12 })).rejects.toThrow("stop after capturing the fresh plan target");
  expect(plannedSpecs).toEqual([{ target: 12, countingMode: "en_words", minChapterLength: 1, maxChapterLength: 30 }]);
  expect(writerTarget).toBe(12);
  expect(await readFile(join(bookDir, "story/runtime/chapter-0001.plan.json"), "utf8")).toContain("An old plan estimate says six words.");
});

it.each(["revise", "conflict"] as const)("resolves capacity %s before invoking the writer", async (status) => {
  const { root, id } = await createRunnerWork();
  const memo = vi.spyOn(PlannerAgent.prototype, "planChapterMemo").mockImplementation(async (input) => ({
    chapter: input.chapterNumber,
    goal: "Mara gets a copy of the receipt; payment belongs to chapter two.",
    body: input.replanningFeedback ? "Mara bargains for the signed copy. She leaves without payment." : "Mara files forms, checks the seal, and repeats the counter procedure.",
    threadRefs: [],
  }));
  const planReview = vi.spyOn(ChapterPlanReviewerAgent.prototype, "reviewPlan")
    .mockResolvedValueOnce({ feedback: "", capacity: { status, reason: "The counter procedure cannot carry the requested length.", suggestedTarget: 7 } })
    .mockResolvedValue({ feedback: "", capacity: { status: "enough", reason: "The copy is the material result." } });
  const writer = vi.spyOn(WriterAgent.prototype, "writeChapter").mockImplementation(async (input) => {
    expect(input.lengthSpec?.target).toBe(7);
    expect(input.chapterMemo.body).toContain("leaves without payment");
    throw new Error("captured the approved plan");
  });
  const writing = fixturePipeline(root).writeChapters(id, 1);
  if (status === "conflict") {
    await expect(writing).rejects.toMatchObject({ code: "CHAPTER_PLAN_CAPACITY_CONFLICT" });
    expect(writer).not.toHaveBeenCalled();
  } else {
    await expect(writing).rejects.toThrow("captured the approved plan");
    expect(planReview.mock.calls.at(-1)?.[0].lengthSpec).toMatchObject({ target: 7, minChapterLength: 1, maxChapterLength: 30 });
    expect(memo.mock.calls.at(-1)?.[0].replanningFeedback).toContain("counter procedure");
  }
});

it("does not persist a structural issue when repeated evidence cannot target a safe edit", async () => {
  const { root, id, state } = await createRunnerWork({ persistedPlan: true });
  const repeated = "The clerk waits.";
  const content = `${repeated}\n\n${repeated}`;
  const draft = { ...chapterOutput(1), content };
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockImplementation(async (input) => {
    await input.onCandidate?.(draft);
    return draft;
  });
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockResolvedValue({
    summary: "Ambiguous citation.", observations: [{
      ...structureFinding(CHAPTER_STRUCTURE_ISSUE, repeated), targetHash: chapterReviewContentHash(content, 1),
    }],
  });
  quietReaderAndState();

  await expect(fixturePipeline(root, { chapterQualityLimits: { maxReplans: 0 } }).writeChapters(id, 1))
    .rejects.toMatchObject({ code: "CHAPTER_QUALITY_UNRESOLVED", candidatePreserved: true });
  expect(await state.loadChapterIndex(id)).toEqual([]);
});

it("preserves the final checked revision before persistence can fail", async () => {
  const { root, id } = await createRunnerWork({ persistedPlan: true });
  const original = "Mara waits at both counters to get the signed receipt.";
  const revised = "Mara exchanges her ticket for the signed receipt.";
  const draft = { ...chapterOutput(1), content: original };
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockImplementation(async (input) => {
    await input.onCandidate?.(draft);
    return draft;
  });
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_bookDir, content) => ({
    summary: "Checked.",
    observations: content === original ? [structureFinding(SCENE_STRUCTURE_ISSUE, original)] : [],
  }));
  vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: revised, wordCount: 8 });
  vi.spyOn(WriterAgent.prototype, "settleChapterState").mockRejectedValue(new Error("simulated persistence preparation failure"));
  quietReaderAndState();

  await expect(fixturePipeline(root).writeChapters(id, 1)).rejects.toMatchObject({
    message: "simulated persistence preparation failure", candidatePreserved: true,
    recovery: { parameters: { startChapterNumber: 1, chapterCount: 1 } },
  });
  const candidate = JSON.parse(await readFile(join(root, ".inkos/chapter-revision-candidates", id, "1.json"), "utf8"));
  expect(candidate.content).toBe(revised);
});

it.each([true, false])("replans a structural chapter once and gates persistence (repaired: %s)", async (repaired) => {
  const { root, id, state, bookDir } = await createRunnerWork({ persistedPlan: true });
  const baseline = "Mara initials each form and waits at both counters.";
  const replacement = "Mara holds the signed receipt. The clerk covers the duplicate with his hand.";
  vi.spyOn(ChapterPlanReviewerAgent.prototype, "reviewPlan").mockResolvedValue({ feedback: "", capacity: { status: "enough", reason: "The receipt changes what Mara can prove." } });
  const planner = vi.spyOn(PlannerAgent.prototype, "planChapterMemo").mockImplementation(async ({ chapterNumber }) => ({
    chapter: chapterNumber, goal: "Mara gets the signed receipt.", body: "Mara chooses to take the signed receipt and walks out with it. The clerk conceals the duplicate.", threadRefs: [],
  }));
  const writer = vi.spyOn(WriterAgent.prototype, "writeChapter").mockImplementation(async (input) => {
    const output = { ...chapterOutput(1), content: repaired && writer.mock.calls.length > 1 ? replacement : baseline };
    expect(input.candidateDraft).toBeUndefined();
    await input.onCandidate?.(output);
    return output;
  });
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_bookDir, content) => ({
    summary: "Audited current prose.", reviewedContentHash: chapterReviewContentHash(content, 1),
    observations: content === baseline ? [structureFinding(CHAPTER_STRUCTURE_ISSUE, baseline)] : [],
  }));
  quietReaderAndState();
  const reviser = vi.spyOn(ReviserAgent.prototype, "reviseChapter");
  const writing = fixturePipeline(root).writeChapters(id, 1);
  if (repaired) {
    const [result] = await writing;
    expect(result?.revisionApplied).toBe(true);
    expect(result?.review.reviewedContentHash).toBe(chapterReviewContentHash(replacement, 1));
    expect(await state.loadChapterIndex(id)).toHaveLength(1);
  } else {
    await expect(writing).rejects.toMatchObject({ code: "CHAPTER_QUALITY_UNRESOLVED", candidatePreserved: true });
    expect(await state.loadChapterIndex(id)).toEqual([]);
    expect(await readFile(join(root, ".inkos/chapter-revision-candidates", id, "1.json"), "utf8")).toContain(baseline);
  }
  expect(writer).toHaveBeenCalledTimes(2);
  expect(planner).toHaveBeenCalledTimes(1);
  expect(planner.mock.calls[0]?.[0].replanningFeedback).toContain("repeats the counter procedure");
  expect(reviser).not.toHaveBeenCalled();
  expect(await readFile(join(bookDir, "story/runtime/chapter-0001.plan.json"), "utf8")).toContain("conceals the duplicate");
});

it("rechecks the complete first chapter after one bounded revision and retains the continuation", async () => {
  const { root, id, state } = await createRunnerWork({ persistedPlan: true });
  const opening = "林舟先听见门外的剑鸣。".padEnd(515, "声");
  const continuation = "\n\n门里的人把热水搁到凳上。";
  const initial = opening + continuation;
  const final = "剑光劈到门前，林舟抬盾挡住了第一剑。" + continuation;
  const writer = vi.spyOn(WriterAgent.prototype, "writeChapter")
    .mockResolvedValue({ ...chapterOutput(1), content: initial });
  const reviser = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockImplementation(async (_dir, source, _chapter, _findings, _mode, _genre, options) => {
    expect(options?.targetLines).toBeUndefined();
    expect(options?.instruction).toContain("卖点通过动作出现");
    return { revisedContent: source.replace(opening, final.slice(0, -continuation.length)), wordCount: 2 };
  });
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_dir, content) => ({
    summary: "Checked the current chapter.", reviewedContentHash: chapterReviewContentHash(content, 1), observations: [],
  }));
  const review = vi.spyOn(openingReviewModule, "reviewChapterOpening")
    .mockImplementation(async (_ctx, content) => openingReview(content, review.mock.calls.length === 1 ? "revise" : "pass"));
  quietReaderAndState();

  const [result] = await fixturePipeline(root, { openingReviewEnabled: true }).writeChapters(id, 1);
  const [entry] = await state.loadChapterIndex(id);
  expect(writer).toHaveBeenCalledOnce();
  expect(reviser).toHaveBeenCalledOnce();
  expect(review.mock.calls.map((call) => call[1])).toEqual([initial, final]);
  expect(result?.openingReview?.contentHash).toBe(chapterOpeningHash(final, "zh"));
  expect(entry?.openingReview?.contentHash).toBe(chapterOpeningHash(final, "zh"));
  expect(entry?.openingReview?.verdict).toBe("pass");
});

it.each([true, false])("routes evidence-backed causal gaps to a bounded repair and rechecks publication (repaired: %s)", async (repaired) => {
  const { root, id, state } = await createRunnerWork({ persistedPlan: true });
  const first = "Mara checks one ticket.\n\nHer brother keeps the door open.\n\nShe says all tickets match.";
  const final = first.replace("She says all tickets match.", "She checks the others against the stub and puts them back.");
  const sourceRef = { sourceId: "chapter-1", quote: "She says all tickets match." };
  const detail = { code: `${CHAPTER_CAUSALITY}-coverage`, assessment: "issue" as const,
    summary: "Checking one ticket cannot establish that all of them match.", evidence: [], sourceRefs: [sourceRef] };
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockResolvedValue({ ...chapterOutput(1), content: first });
  const review = vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_dir, content) => ({
    summary: "Reviewed.", reviewedContentHash: chapterReviewContentHash(content, 1),
    observations: content === first ? [detail, { ...detail, code: CHAPTER_CAUSALITY }] : [],
  }));
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: repaired ? final : first, wordCount: 17 });
  quietReaderAndState();
  vi.spyOn(WriterAgent.prototype, "settleChapterState").mockResolvedValue({ ...chapterOutput(1), content: final });

  const task = fixturePipeline(root).writeChapters(id, 1);
  if (repaired) {
    const [result] = await task;
    expect(result?.review.reviewedContentHash).toBe(chapterReviewContentHash(final, 1));
    expect(review.mock.calls[1]?.[4].priorFindings).toEqual([detail]);
  } else {
    await expect(task).rejects.toMatchObject({ code: "CHAPTER_QUALITY_UNRESOLVED", candidatePreserved: true });
    expect(await state.loadChapterIndex(id)).toEqual([]);
  }
  expect(revise.mock.calls[0]?.[6]?.revisionPlan?.targetLines).toEqual([{ startLine: 5, endLine: 5 }]);
  expect(revise.mock.calls[0]?.[6]?.cleanupQuotes).toEqual([]);
});

it("retains an opening whose blind review remains weak after the configured limit", async () => {
  const { root, id, state } = await createRunnerWork({ persistedPlan: true });
  const content = "林舟先听见门外的剑鸣。";
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockResolvedValue({ ...chapterOutput(1), content });
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockResolvedValue({ summary: "Checked.", observations: [] });
  vi.spyOn(openingReviewModule, "reviewChapterOpening").mockImplementation(async (_ctx, prose) => openingReview(prose, "revise"));
  quietReaderAndState();

  await expect(fixturePipeline(root, { openingReviewEnabled: true, chapterQualityLimits: { maxOpeningRevisions: 0 } }).writeChapters(id, 1))
    .rejects.toMatchObject({ code: "CHAPTER_QUALITY_UNRESOLVED", candidatePreserved: true });
  expect(await state.loadChapterIndex(id)).toEqual([]);
  const candidate = JSON.parse(await readFile(join(root, ".inkos/chapter-revision-candidates", id, "1.json"), "utf8"));
  expect(candidate.content).toBe(content);
});

it("repairs a cited scene and a separate prose issue before reviewing the final text", async () => {
  const { root, id, state } = await createRunnerWork({ persistedPlan: true });
  const scene = "Mara waits at both counters to get the signed receipt.";
  const recap = "She remembered waiting at both counters to get it.";
  const before = `${scene}\n\n${recap}`;
  const after = "Mara trades her ticket for the signed receipt. It bears her father's name.";
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockResolvedValue({ ...chapterOutput(1), content: before });
  vi.spyOn(WriterAgent.prototype, "settleChapterState").mockResolvedValue({ ...chapterOutput(1), content: after });
  const audit = vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_bookDir, content) => ({
    summary: "Read current prose.", reviewedContentHash: chapterReviewContentHash(content, 1),
    observations: content === before ? [structureFinding(SCENE_STRUCTURE_ISSUE, scene), structureFinding("procedure-displaces-scene", recap)]
      .map(finding => ({ ...finding, targetHash: chapterReviewContentHash(before, 1) })) : [{
      ...structureFinding("reader-wording", after), assessment: "observation", summary: "The name sets up the next decision.",
    }],
  }));
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: after, wordCount: 13 });
  quietReaderAndState();
  const [result] = await fixturePipeline(root).writeChapters(id, 1);
  expect(revise).toHaveBeenCalledOnce();
  expect(revise.mock.calls[0]?.[6]?.revisionPlan?.sharedDecisions).toContain("Restructure the complete scene");
  expect(revise.mock.calls[0]?.[6]?.revisionPlan?.sharedDecisions).toContain("keep the change or the specific question it opens");
  expect(revise.mock.calls[0]?.[6]?.revisionPlan?.targetLines).toEqual([{ startLine: 1, endLine: 1 }, { startLine: 3, endLine: 3 }]);
  expect(revise.mock.calls[0]?.[3].map(finding => finding.code)).toEqual([SCENE_STRUCTURE_ISSUE, "procedure-displaces-scene"]);
  expect(audit.mock.calls[1]?.[1]).toBe(after);
  expect(audit.mock.calls[1]?.[4].planOnly).not.toBe(true);
  expect(result?.review.reviewedContentHash).toBe(chapterReviewContentHash(after, 1));
  const [metadata] = await state.loadChapterIndex(id);
  expect(metadata?.observations.map((finding) => finding.code)).toEqual(["reader-wording"]);
  expect(metadata?.observations[0]?.targetHash).toBe(chapterReviewContentHash(after, 1));
});

it("regenerates on the preceding checkpoint and archives only the accepted replacement", async () => {
  const { root, id, state, bookDir } = await createRunnerWork({ persistedPlan: true });
  const original = chapterOutput(1);
  const replacement = { ...original, content: "Mara takes the signed receipt and catches the clerk's glance." };
  const writer = vi.spyOn(WriterAgent.prototype, "writeChapter").mockResolvedValueOnce(original).mockResolvedValueOnce(replacement);
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockResolvedValue({ summary: "Checked.", observations: [] });
  vi.spyOn(ChapterPlanReviewerAgent.prototype, "reviewPlan").mockResolvedValue({ feedback: "", capacity: { status: "enough", reason: "The choice completes the scene." } });
  const planner = vi.spyOn(PlannerAgent.prototype, "planChapterMemo").mockImplementation(async ({ chapterNumber }) => ({
    chapter: chapterNumber, goal: "Mara gets the signed receipt.", body: "Mara makes the exchange and leaves with the receipt.", threadRefs: [],
  }));
  quietReaderAndState();
  const pipeline = fixturePipeline(root);
  await pipeline.writeNextChapter(id);
  const [before] = await state.loadChapterIndex(id);
  const scope = vi.spyOn(SourceLocatorAgent.prototype, "select").mockResolvedValue({ wholeDocument: false, selections: [], reason: "Opening only." });
  await expect(withExecutionEvidence(() => {}, () => pipeline.regenerateChapter(id, 1, "Regenerate the whole chapter."),
    undefined, undefined, "Rewrite the opening only.")).rejects.toMatchObject({ code: "ARTIFACT_EDIT_NOT_AUTHORIZED" });
  expect(scope.mock.calls[0]?.[1]).toBe("Rewrite the opening only.");
  expect(await state.loadChapterIndex(id)).toEqual([before]);
  expect(await listChapterVersions(bookDir, 1)).toEqual([]);
  const accepted = await pipeline.regenerateChapter(id, 1);
  expect(accepted).toMatchObject({ changed: true, chapterNumber: 1 });
  expect(planner.mock.calls[0]?.[0].replanningFeedback).toContain("The receipt is sealed.");
  expect(writer.mock.calls[1]?.[0].bookDir).not.toBe(bookDir);
  expect(writer.mock.calls[1]?.[0].candidateDraft).toBeUndefined();
  const [after] = await state.loadChapterIndex(id);
  expect(after?.createdAt).toBe(before?.createdAt);
  expect(await listChapterVersions(bookDir, 1)).toMatchObject([{ source: "regeneration" }]);
  const file = (await readdir(join(bookDir, "chapters"))).find((name) => name.endsWith(".md"));
  expect(await readFile(join(bookDir, "chapters", file!), "utf8")).toContain(replacement.content);
});

function structureFinding(code: string, quote: string) {
  return { code, summary: "The scene repeats the counter procedure without changing Mara's choice.",
    category: "quality" as const, assessment: "issue" as const, evidence: [], targetHash: chapterReviewContentHash(quote, 1),
    sourceRefs: [{ sourceId: "chapter-1", quote }] };
}

function openingReview(content: string, verdict: "pass" | "revise"): OpeningReview {
  const finding = { assessment: verdict === "pass" ? "strong" as const : "material_issue" as const,
    evidence: content.slice(0, Math.min(content.length, 10)), reason: "卖点通过动作出现。" };
  return {
    contentHash: chapterOpeningHash(content, "zh"), verdict, summary: "整章应更完整地兑现卖点。",
    reading: finding,
    checks: { naturalness: finding, immersion: finding, voice: finding, premise: finding, payoff: finding, momentum: finding, prose: finding },
  };
}

function fixturePipeline(root: string, extra: Partial<ConstructorParameters<typeof PipelineRunner>[0]> = {}) {
  const client = createLLMClient({
    service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture",
    baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0,
  });
  return new PipelineRunner({ projectRoot: root, client, model: "fixture", ...extra });
}

function quietReaderAndState() {
  vi.spyOn(ReaderSimulatorAgent.prototype, "simulateChapter").mockResolvedValue({
    summary: "The action is clear.", observations: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  });
  vi.spyOn(StateValidatorAgent.prototype, "validate").mockResolvedValue({ consistent: true, reconciliationRequired: false, observations: [] });
}

it("cleans only cited paragraphs and keeps the xuanhuan voice through both revision paths", async () => {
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
  const canon = "灵力耗尽便无法御盾。";
  const setupScope = "只建基础，不生成小说正文。";
  await writeFile(join(bookDir, "story/book_rules.md"), `# 书规\n${canon}\n${setupScope}\n`, "utf8");
  await writeFile(join(bookDir, "story/book_rules.json"), JSON.stringify({ version: "2", prohibitions: [], enableFullCastTracking: false, allowedDeviations: [] }));
  await createInitialRuntimeState({ bookDir, language: "zh" });
  await state.saveChapterIndex(id, []);
  await state.snapshotState(id, 0);
  await mkdir(join(bookDir, "story/runtime"), { recursive: true });
  await savePersistedPlan(bookDir, {
    intent: { chapter: 1, goal: "挡住剑气，守住山门。" },
    memo: { chapter: 1, goal: "挡住剑气，守住山门。", body: "林舟用灵盾挡住一剑，灵力几乎耗尽，师弟接住他。", threadRefs: [] },
    intentMarkdown: "挡住剑气，守住山门。", runtimePath: "runtime/chapter-1.intent.md", plannerInputs: [], readerReviewed: true,
    capacity: { status: "enough", reason: "剑气造成的压力和结果能支撑本章。" },
  }, { target: 60, countingMode: "zh_chars" });
  const opening = "轰—";
  const unclear = "剑气轰盾，灵力催转，林舟方稳盾面。";
  const dialogue = '师弟扶了他一把"师兄，成了！"';
  const repeated = "山门还在。";
  const recap = "林舟想起了御盾五步，逐一想了一遍，才记起这一剑没劈进山门。";
  const content = [opening, unclear, dialogue, repeated, recap, repeated].join("\n\n");
  const action = "剑气砸在灵盾上，林舟催动最后一缕灵力，盾面总算稳住了。";
  const resultLine = "林舟咧嘴笑了，腿还在抖，这一剑终究没劈进山门。";
  const revised = [opening, action, dialogue, repeated, resultLine, repeated].join("\n\n");
  const draft = { ...chapterOutput(1), title: "守住山门", content };
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockResolvedValue(draft);
  vi.spyOn(WriterAgent.prototype, "settleChapterState").mockImplementation(async (input) => ({ ...draft, content: input.content }));
  const finding = (code: string, quote: string, summary: string) => ({
    code, summary, assessment: "issue" as const, category: "quality" as const, evidence: [],
    sourceRefs: [{ sourceId: "chapter-1", quote }],
  });
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_dir, text) => ({
    summary: "符合本章事件。",
    observations: text === content ? [
      finding("prose-readability-action", unclear, "动作挤成几个生硬的短语，读不清谁在用力。"),
      finding("procedure-displaces-scene", recap, "已经挡住剑气，复述步骤打断了人物的反应。"),
      finding("prose-readability-ambiguous", repeated, "原文中有两处同样的句子，不能据此决定要改哪一句。"),
      { ...finding("prose-readability-stale", dialogue, "另一版本的意见。"), targetHash: "sha256:old" },
    ] : [],
  }));
  vi.spyOn(ReaderSimulatorAgent.prototype, "simulateChapter").mockResolvedValue({ summary: "挡住一剑的过程与反应完整。", observations: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
  vi.spyOn(StateValidatorAgent.prototype, "validate").mockResolvedValue({ consistent: true, reconciliationRequired: false, observations: [] });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter");
  const requests: Array<{ messages: Array<{ role: string; content: string }>; tools?: unknown[] }> = [];
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const replacement = requests.length === 1 ? `【第1处】\n${action}\n【第2处】\n${resultLine}` : revised;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: replacement } }] });
  });
  const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture", baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0 });
  const pipeline = new PipelineRunner({ projectRoot: root, client, model: "fixture" });
  const [result] = await pipeline.writeChapters(id, 1);
  expect(result?.review.observations).not.toContainEqual(expect.objectContaining({ code: "deslop-unavailable" }));
  const chapterFile = (await readdir(join(bookDir, "chapters"))).find((file) => file.endsWith(".md"));
  expect(await readFile(join(bookDir, "chapters", chapterFile!), "utf8")).toContain(revised);
  expect(revise.mock.calls[0]?.[6]?.revisionPlan?.targetLines).toEqual([
    { startLine: 3, endLine: 3 }, { startLine: 9, endLine: 9 },
  ]);
  expect(revise.mock.calls[0]?.[6]?.cleanupQuotes).toEqual([unclear, recap]);
  await pipeline.reviseDraft(id, 1, "anti-detect");
  expect(revise).toHaveBeenCalledTimes(2);
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.tools ?? []).toHaveLength(0);
    const input = request.messages.map(message => message.content).join("\n");
    expect(input).toContain(canon);
    expect(input).not.toContain(setupScope);
    const prompt = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    expect(prompt).toContain("### inkos-author-style");
    expect(prompt).not.toContain("### novel-live-writing");
    expect(prompt).not.toContain("对话强制「」");
    expect(prompt).toContain("## 审稿与修订");
    expect(prompt).toContain("句式、段长服从意思和阅读节奏");
    expect(prompt).not.toContain("一段陈述正文只在段末放一个句号");
  }
  const cleanup = revise.mock.calls[0]?.[6]?.contextPackage.selectedContext.find((entry) => entry.source === "pipeline:semantic-prose-cleanup");
  expect(cleanup?.excerpt).toContain("先读完整场，只修引用指出的问题");
  expect(cleanup?.excerpt).toContain("留住人物在意的事、说话口气和有效的生活细节");
  expect(cleanup?.excerpt).toContain("重复解释或与眼下无关的例行过程可以合并或略去");
  expect(await readFile(join(bookDir, "chapters", chapterFile!), "utf8")).toContain(revised);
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
