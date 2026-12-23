import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareWorkerMessages, type AgentContext } from "../agents/base.js";
import { CHAPTER_STRUCTURE_ISSUE, SCENE_STRUCTURE_ISSUE, ContinuityAuditor } from "../agents/continuity.js";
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
import { chapterRevisionCandidate } from "../pipeline/chapter-revision-candidate.js";
import { savePersistedPlan } from "../pipeline/persisted-governed-plan.js";
import { createInitialRuntimeState } from "../state/runtime-state-store.js";
import { StateManager } from "../state/manager.js";
import { createWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { withExecutionEvidence } from "../harness/execution-evidence.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { listChapterVersions } from "../state/chapter-workspace.js";
import { renderChapterDocument } from "../utils/chapter-document.js";

vi.mock("../utils/proxy-fetch.js", () => ({ fetchWithProxy: vi.fn() }));

const roots: string[] = [];

beforeEach(() => {
  vi.spyOn(ReviserAgent.prototype, "polishChapter").mockRejectedValue(new Error("Unexpected automatic whole-chapter polish"));
});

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

it.each(["completed", "failed", "empty", "aborted", "draft-drift", "cleanup-drift", "repeated-drift"] as const)("persists only chapter-plan-compliant prose (%s)", async (deslopStatus) => {
  const { root, id, state, bookDir, book } = await createRunnerWork({ persistedPlan: true, target: 12 });

  const order: string[] = [];
  const citedSpan = "Mara signs the receipt before checking the name.";
  const draft = {
    ...chapterOutput(1),
    content: `${citedSpan}\n\nThe clerk seals it.`,
    tokenUsage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
  };
  const deslopContent = "Before checking the name, Mara signs the receipt.\n\nThe clerk seals it.";
  const laterChapter = "The clerk pays Mara the balance and licenses the receipt system to ten other shops.";
  const needsRepair = ["failed", "empty", "cleanup-drift"].includes(deslopStatus);
  const savedContent = deslopStatus === "completed" || needsRepair ? deslopContent : draft.content;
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
  const hasSceneFinding = ["completed", "failed", "empty", "aborted", "cleanup-drift"].includes(deslopStatus);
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
      reviewedContentHash: chapterReviewContentHash(content, 1),
      observations: [
        { ...sceneFinding, code: "unrelated-finding", assessment: "observation", sourceRefs: [{ sourceId: "chapter-1", quote: content.split(". ")[0] + "." }] },
        ...(hasSceneFinding && content.includes(citedSpan) ? [sceneFinding] : []),
        ...(content.includes(laterChapter) ? [offPlan] : []),
      ],
      tokenUsage: { promptTokens: 4, completionTokens: 5, totalTokens: 9 },
    };
  });
  const reader = vi.spyOn(ReaderSimulatorAgent.prototype, "simulateChapter")
    .mockRejectedValue(new Error("optional reader offline"));
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockImplementation(async function (this: ReviserAgent, ...args) {
    expect(args[1]).toBe(draft.content);
    expect(args[2]).toBe(1);
    expect(args[5]).toBe("Mystery");
    expect(args[4]).toBe("spot-fix");
    if (args[6]?.targetLines) {
      order.push("repair");
      expect(args[3]).toEqual([expect.objectContaining(sceneFinding)]);
      expect(args[6].targetLines).toEqual([{ startLine: 1, endLine: 1 }]);
      expect(args[6].maxRangeShare).toBe(0.5);
      return { revisedContent: deslopContent, wordCount: 12 };
    }
    order.push("deslop");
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
      revisedContent: deslopStatus === "empty" ? "   "
        : deslopStatus === "cleanup-drift" ? deslopContent + " " + laterChapter
        : deslopContent,
      wordCount: 13,
      tokenUsage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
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
    expect(reader).toHaveBeenCalledOnce();
    expect(validate).not.toHaveBeenCalled();
    expect(await state.loadChapterIndex(id)).toEqual([]);
    return;
  }
  const [result] = await writing;
  expect(result?.title).toBe(draft.title);
  expect(ReviserAgent.prototype.polishChapter).not.toHaveBeenCalled();
  const cleanupChanged = deslopStatus === "completed" || deslopStatus === "cleanup-drift";
  expect(onStage.mock.calls).toEqual([
    [1, "prepare", "running"], [1, "prepare", "completed"],
    [1, "draft", "running"], [1, "draft", "completed"],
    [1, "review", "running"],
    ...(deslopStatus === "draft-drift" ? [[1, "draft-revision", "running"], [1, "draft-revision", "completed"]] as const : []),
    [1, "review", "completed"],
    [1, "cleanup", "running"], [1, "cleanup", cleanupChanged ? "completed" : hasSceneFinding ? "unavailable" : "unchanged"],
    [1, "final-check", "running"], [1, "final-check", deslopStatus === "cleanup-drift" ? "reverted" : "completed"],
    [1, "save", "running"], [1, "save", "completed"],
  ]);
  expect(onChapterComplete).toHaveBeenCalledWith(result, 1, 1);
  expect(planner).not.toHaveBeenCalled();

  expect(order).toEqual([
    ...(deslopStatus === "draft-drift" ? ["writer", "audit"] : []),
    "writer", "audit", ...(hasSceneFinding ? ["deslop"] : []),
    ...(cleanupChanged ? ["audit"] : []),
    ...(needsRepair ? ["repair", "audit"] : []),
    ...(deslopStatus === "completed" || needsRepair ? ["settle"] : []),
    "validator",
  ]);
  expect(reader).toHaveBeenCalledTimes(2);
  expect(reader.mock.calls[1]![0].chapterContent).toBe(savedContent);
  expect(revise).toHaveBeenCalledTimes(needsRepair ? 2 : hasSceneFinding ? 1 : 0);
  expect(validate).toHaveBeenCalledTimes(1);
  const cleanupUsageRecorded = hasSceneFinding && deslopStatus !== "failed";
  const usage = {
    promptTokens: 5 + (cleanupUsageRecorded ? 2 : 0) + (cleanupChanged ? 4 : 0) + (needsRepair ? 4 : 0) + (deslopStatus === "draft-drift" ? 5 : 0),
    completionTokens: 7 + (cleanupUsageRecorded ? 3 : 0) + (cleanupChanged ? 5 : 0) + (needsRepair ? 5 : 0) + (deslopStatus === "draft-drift" ? 7 : 0),
    totalTokens: 12 + (cleanupUsageRecorded ? 5 : 0) + (cleanupChanged ? 9 : 0) + (needsRepair ? 9 : 0) + (deslopStatus === "draft-drift" ? 12 : 0),
  };
  expect(result?.tokenUsage).toEqual(usage);
  expect(result?.review.observations).not.toContainEqual(expect.objectContaining({ code: "unclear-choice" }));
  expect(result?.review.observations).toContainEqual(expect.objectContaining({
    code: "unrelated-finding", sourceRefs: [expect.objectContaining({ quote: savedContent.split(". ")[0] + "." })],
  }));
  if (deslopStatus === "cleanup-drift") {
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
  const toolRequests: string[] = [];
  const creativeRequests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    const tool = request.tools?.[0]?.function.name;
    if (!tool) {
      creativeRequests.push(request);
      const content = creativeRequests.length === 1 ? oldContent : newContent;
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: `Chapter 1: The Receipt\n\n${content}` } }] });
    }
    toolRequests.push(tool);
    expect(tool).toBe("submit_runtime_state_delta");
    const args = {
      postSettlement: "Mara signs the receipt.",
      factOps: { upsert: [], expire: [] }, hookOps: { upsert: [], mention: [], resolve: [], defer: [] },
      chapterSummary: {
        title: "Another Name", characters: "Mara", events: "Mara signs the receipt.",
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
    return { summary: "Checked the signature order.", reviewedContentHash: chapterReviewContentHash(content, 1), observations: content === oldContent ? [{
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
    expect(new Set(toolRequests)).toEqual(new Set(["submit_runtime_state_delta"]));
    expect(chapterFile).toBe("0001_The_Receipt.md");
    expect(await readFile(join(bookDir, "story/snapshots/1/chapter_summaries.md"), "utf8")).toContain("The Receipt");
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
  expect(draftPrompt).toContain("use the title already chosen for this chapter in the outline verbatim");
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
    reviewedContentHash: chapterReviewContentHash(content, 1),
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

it("checks a length-corrected draft without running another edit or repeating the review", async () => {
  const { root, id, state } = await createRunnerWork({ persistedPlan: true });
  const draft = { ...chapterOutput(1), draftRepairApplied: true };
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockResolvedValue(draft);
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter");
  const audit = vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_, content) => ({
    summary: "Reviewed.", reviewedContentHash: chapterReviewContentHash(content, 1), observations: [],
  }));
  quietReaderAndState();
  const onStage = vi.fn();
  const [result] = await fixturePipeline(root).writeChapters(id, 1, { onStage });
  expect(onStage).toHaveBeenCalledWith(1, "cleanup", "unchanged");
  expect(onStage).toHaveBeenCalledWith(1, "final-check", "completed");
  expect(audit).toHaveBeenCalledOnce();
  expect(ReaderSimulatorAgent.prototype.simulateChapter).toHaveBeenCalledOnce();
  expect(revise).not.toHaveBeenCalled();
  expect(ReviserAgent.prototype.polishChapter).not.toHaveBeenCalled();
  expect(result?.revisionApplied).toBe(true);
  expect(result?.review.reviewedContentHash).toBe(chapterReviewContentHash(draft.content, 1));
  expect(await state.loadChapterIndex(id)).toHaveLength(1);
});

async function saveLegacyEditorialDraft(root: string, id: string, content: string) {
  const draft = chapterOutput(1);
  const candidate = await chapterRevisionCandidate({
    projectRoot: root, bookId: id, chapterNumber: 1, source: "previous plan", authorRequest: "", writing: true,
    lengthSpec: { target: 10, countingMode: "en_words", minChapterLength: 1, maxChapterLength: 30 },
  });
  await candidate.saveEditorial(content, draft.title, {
    writerCount: draft.wordCount, revisionApplied: true, followUp: false, prior: [], polishComparison: draft.content,
  });
}

it("retries a legacy editorial draft after review fails without writing or polishing it again", async () => {
  const { root, id, state } = await createRunnerWork({ persistedPlan: true });
  const draft = chapterOutput(1);
  const edited = draft.content + " She pockets the key.";
  await saveLegacyEditorialDraft(root, id, edited);
  const writer = vi.spyOn(WriterAgent.prototype, "writeChapter");
  const audit = vi.spyOn(ContinuityAuditor.prototype, "auditChapter")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ summary: "Reviewed.", reviewedContentHash: chapterReviewContentHash(edited, 1), observations: [] });
  quietReaderAndState();
  const settle = vi.spyOn(WriterAgent.prototype, "settleChapterState").mockResolvedValue({ ...draft, content: edited });
  await expect(fixturePipeline(root).writeChapters(id, 1)).rejects.toMatchObject({ code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE" });
  expect(await state.loadChapterIndex(id)).toEqual([]);
  const onStage = vi.fn();
  const [result] = await fixturePipeline(root).writeChapters(id, 1, { onStage });
  expect(onStage).toHaveBeenCalledWith(1, "final-check", "completed");
  expect(audit.mock.calls.map(([, content]) => content)).toEqual([edited, edited]);
  expect(ReviserAgent.prototype.polishChapter).not.toHaveBeenCalled();
  expect(writer).not.toHaveBeenCalled();
  expect(settle.mock.calls[0]![0].content).toBe(edited);
  expect(result?.review.reviewedContentHash).toBe(chapterReviewContentHash(edited, 1));
});

it("does not publish a legacy editorial draft that still deviates from the plan", async () => {
  const { root, id, state } = await createRunnerWork({ persistedPlan: true });
  const draft = chapterOutput(1);
  const changed = draft.content + " The clerk pays her early.";
  await saveLegacyEditorialDraft(root, id, changed);
  const writer = vi.spyOn(WriterAgent.prototype, "writeChapter");
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_dir, content) => ({
    summary: "Reviewed.", reviewedContentHash: chapterReviewContentHash(content, 1),
    observations: content === changed ? [structureFinding("chapter-plan-deviation", changed)] : [],
  }));
  quietReaderAndState();
  await expect(fixturePipeline(root).writeChapters(id, 1)).rejects.toMatchObject({
    code: "CHAPTER_QUALITY_UNRESOLVED", candidatePreserved: true, pauseProduction: true,
  });
  expect(writer).not.toHaveBeenCalled();
  expect(ReviserAgent.prototype.polishChapter).not.toHaveBeenCalled();
  expect(await state.loadChapterIndex(id)).toEqual([]);
  expect(StateValidatorAgent.prototype.validate).not.toHaveBeenCalled();
});

it("persists chapter one without an opening review and without an opening-check stage", async () => {
  const { root, id, state } = await createRunnerWork({ persistedPlan: true });
  const content = "Mara hears a sword ring outside.";
  vi.spyOn(WriterAgent.prototype, "writeChapter").mockResolvedValue({ ...chapterOutput(1), content });
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockResolvedValue({ summary: "Checked.", reviewedContentHash: chapterReviewContentHash(content, 1), observations: [] });
  quietReaderAndState();
  const onStage = vi.fn();

  const [result] = await fixturePipeline(root).writeChapters(id, 1, { onStage });
  const [entry] = await state.loadChapterIndex(id);
  expect(result?.chapterNumber).toBe(1);
  expect(entry).not.toHaveProperty("openingReview");
  expect(entry).not.toHaveProperty("openingReviewHistory");
  expect(onStage.mock.calls.map(([, stage]) => stage)).not.toContain("opening-check");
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
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_dir, text) =>
    ({ summary: "Checked.", reviewedContentHash: chapterReviewContentHash(text, 1), observations: [] }));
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

it.each(["anti-detect", "polish"] as const)("cleans only cited paragraphs and keeps the xuanhuan voice through manual %s", async (mode) => {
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
    reviewedContentHash: chapterReviewContentHash(text, 1),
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
  const requests: Array<{ model: string; messages: Array<{ role: string; content: string }>; tools?: unknown[] }> = [];
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const replacement = requests.length === 1 ? `【第1处】\n${action}\n【第2处】\n${resultLine}` : revised;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: replacement } }] });
  });
  const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture", baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0 });
  const pipeline = new PipelineRunner({ projectRoot: root, client, model: "fixture",
    modelOverrides: { reviser: "repair-fixture", "chapter-polisher": "editor-fixture" } });
  const [result] = await pipeline.writeChapters(id, 1);
  expect(result?.review.observations).not.toContainEqual(expect.objectContaining({ code: "deslop-unavailable" }));
  const chapterFile = (await readdir(join(bookDir, "chapters"))).find((file) => file.endsWith(".md"));
  expect(await readFile(join(bookDir, "chapters", chapterFile!), "utf8")).toContain(revised);
  expect(revise.mock.calls[0]?.[6]?.revisionPlan?.targetLines).toEqual([
    { startLine: 3, endLine: 3 }, { startLine: 9, endLine: 9 },
  ]);
  expect(revise.mock.calls[0]?.[6]?.cleanupQuotes).toEqual([unclear, recap]);
  expect(requests.map(request => request.model)).toEqual(["repair-fixture"]);
  await pipeline.reviseDraft(id, 1, mode, mode === "polish" ? "润色本章，保留情节和人物口吻。" : undefined);
  expect(revise).toHaveBeenCalledTimes(2);
  expect(revise.mock.calls[1]?.[4]).toBe(mode);
  expect(requests.map(request => request.model)).toEqual(["repair-fixture", "repair-fixture"]);
  for (const request of requests) {
    expect(request.tools ?? []).toHaveLength(0);
    const input = request.messages.map(message => message.content).join("\n");
    expect(input).toContain(canon);
    expect(input).not.toContain(setupScope);
    const prompt = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    expect(prompt).toContain("### inkos-author-style");
    expect(prompt).not.toContain("### novel-live-writing");
    // The author-style Skill quotes "对话强制「」" to override it, so check a marker only novel-live-writing carries.
    expect(prompt).not.toContain("朱雀真人率");
    expect(prompt).toContain("## 审稿与修订");
    expect(prompt).toContain("先按整场阅读效果判断");
    expect(prompt).toContain("只做语言修订时，保留事件、事实、因果、时序、视角、人物声音与动机");
    expect(prompt).not.toContain("一段陈述正文只在段末放一个句号");
  }
  const cleanup = revise.mock.calls[0]?.[6]?.contextPackage.selectedContext.find((entry) => entry.source === "pipeline:semantic-prose-cleanup");
  expect(cleanup?.excerpt).toContain("先读完整场，只修引用指出的问题");
  expect(cleanup?.excerpt).toContain("留住人物在意的事、说话口气和有效的生活细节");
  expect(cleanup?.excerpt).toContain("重复解释或与眼下无关的例行过程可以合并或略去");
  expect(await readFile(join(bookDir, "chapters", chapterFile!), "utf8")).toContain(revised);
});

it("skips composer, reviser and writes when a standalone reader pass finds nothing actionable", async () => {
  const { root, id, state, bookDir } = await createRunnerWork();
  const content = "Mara signs the receipt before checking the name.";
  await mkdir(join(bookDir, "chapters"), { recursive: true });
  await writeFile(join(bookDir, "chapters", "0001_The_Receipt.md"), renderChapterDocument(1, "The Receipt", content, "en"));
  await state.saveChapterIndex(id, [{
    number: 1, title: "The Receipt", wordCount: 8, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    observations: [], provenance: "generated" as const,
  }]);
  const composer = vi.spyOn(ComposerAgent.prototype, "selectTaskContext");
  const reviser = vi.spyOn(ReviserAgent.prototype, "reviseChapter");
  const writer = vi.spyOn(WriterAgent.prototype, "settleChapterState");
  const auditor = vi.spyOn(ContinuityAuditor.prototype, "auditChapter");
  vi.spyOn(ReaderSimulatorAgent.prototype, "simulateChapter").mockResolvedValue({
    summary: "Mara's choice reads clearly.",
    // No cited source: nothing is executable, so nothing may be revised.
    observations: [],
    tokenUsage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  });

  const result = await fixturePipeline(root).reviseDraft(id, undefined, "spot-fix", "reader pass", undefined, undefined, { enabled: true });

  expect(result).toMatchObject({ chapterNumber: 1, changed: false, readerSummary: "Mara's choice reads clearly." });
  expect(composer).not.toHaveBeenCalled();
  expect(reviser).not.toHaveBeenCalled();
  expect(writer).not.toHaveBeenCalled();
  expect(auditor).not.toHaveBeenCalled();
  expect(await listChapterVersions(bookDir, 1)).toEqual([]);
  expect(await readFile(join(bookDir, "chapters", "0001_The_Receipt.md"), "utf8")).toContain(content);
});

it.each(["spot-fix","polish"] as const)("does not adopt a too-long %s over an existing chapter",async mode=>{
  const {root,id,state,bookDir}=await createRunnerWork();
  const title="The Receipt", now=new Date().toISOString();
  const original=renderChapterDocument(1,title,"Mara finds the receipt.","en");
  const path=join(bookDir,"chapters","0001_The Receipt.md");
  await mkdir(join(bookDir,"chapters"),{recursive:true});
  await writeFile(path,original);
  await state.saveChapterIndex(id,[{number:1,title,wordCount:4,createdAt:now,updatedAt:now,observations:[],provenance:"generated"}]);
  const revise=vi.spyOn(ReviserAgent.prototype,"reviseChapter").mockResolvedValue({revisedContent:"word ".repeat(31),wordCount:4});
  await expect(fixturePipeline(root).reviseDraft(id,1,mode,"Clarify the receipt.")).rejects.toMatchObject({code:"CHAPTER_LENGTH_OUT_OF_RANGE"});
  expect(revise.mock.calls[0]![6]?.keepNearestLength).toBe(false);
  expect(await readFile(path,"utf8")).toBe(original);
  expect(await listChapterVersions(bookDir,1)).toEqual([]);
});

it("repairs only the passage cited by a standalone reader pass", async () => {
  const { root, id, state, bookDir } = await createRunnerWork();
  const title = "The Receipt";
  const quote = "The receipt was dealt with in a confusing way.";
  const content = ["Mara walks in.", quote, "The clerk closes the door."].join("\n\n");
  const revised = content.replace(quote, "Mara checks the name and signs the receipt.");
  const now = new Date().toISOString();
  const chapterFile = join(bookDir, "chapters", "0001_The Receipt.md");
  await mkdir(join(bookDir, "chapters"), { recursive: true });
  await writeFile(chapterFile, renderChapterDocument(1, title, content, "en"));
  await state.saveChapterIndex(id, [{
    number: 1, title, wordCount: 17, createdAt: now, updatedAt: now, observations: [], provenance: "generated",
  }]);
  const finding = {
    code: "reader-unclear-action", summary: "The handling of the receipt is unclear.",
    assessment: "issue" as const, category: "quality" as const, evidence: [],
    sourceRefs: [{ sourceId: "chapter-1", quote }],
  };
  quietReaderAndState();
  vi.mocked(ReaderSimulatorAgent.prototype.simulateChapter).mockResolvedValue({
    summary: "Clarify the signature.", observations: [finding],
    tokenUsage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  });
  vi.spyOn(ComposerAgent.prototype, "selectTaskContext").mockResolvedValue({ chapter: 1, selectedContext: [] });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: revised, wordCount: 17 });
  vi.spyOn(WriterAgent.prototype, "settleChapterState").mockResolvedValue({ ...chapterOutput(1), title, content: revised, wordCount: 17 });
  vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockResolvedValue({ summary: "Reviewed.", observations: [] });

  const result = await fixturePipeline(root).reviseDraft(id, undefined, "spot-fix", "reader pass", undefined, undefined, { enabled: true });

  expect(result).toMatchObject({ chapterNumber: 1, changed: true, readerSummary: "Clarify the signature." });
  expect(revise).toHaveBeenCalledOnce();
  expect(revise.mock.calls[0]?.[3]).toEqual([expect.objectContaining(finding)]);
  expect(revise.mock.calls[0]?.[6]?.targetLines).toEqual([{ startLine: 3, endLine: 3 }]);
  const savedFile = (await readdir(join(bookDir, "chapters"))).find((name) => name.startsWith("0001") && name.endsWith(".md"));
  expect(await readFile(join(bookDir, "chapters", savedFile!), "utf8")).toContain(revised);
  expect(await listChapterVersions(bookDir, 1)).toMatchObject([{ source: "revision" }]);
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
