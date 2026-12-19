import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CHAPTER_CANON, CHAPTER_LENGTH_FIT, CHAPTER_OUTCOME, CHAPTER_PLAN_DEVIATION, CHAPTER_TIMELINE, ContinuityAuditor, OPENING_QUALITY, PROCEDURE_DISPLACES_SCENE } from "../agents/continuity.js";
import * as lengthRequests from "../agents/chapter-length-request.js";
import { ReaderSimulatorAgent } from "../agents/reader-simulator.js";
import { ComposerAgent } from "../agents/composer.js";
import { PlannerAgent } from "../agents/planner.js";
import { ReviserAgent } from "../agents/reviser.js";
import { StateValidatorAgent } from "../agents/state-validator.js";
import { WriterAgent } from "../agents/writer.js";
import { withExecutionEvidence } from "../harness/execution-evidence.js";
import { createReviseChapterTool, createWriteChaptersTool } from "../harness/tools/longform-production.js";
import { createWorkManifest, loadWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { createLLMClient } from "../llm/provider.js";
import { produceAutonomousChapter } from "../pipeline/autonomous-chapter.js";
import { chapterRevisionCandidate } from "../pipeline/chapter-revision-candidate.js";
import { readReaderHistory, readerPath } from "../pipeline/serial-reader.js";
import { productionPlanPath, readProductionPlan } from "../pipeline/production-plan.js";
import { PipelineRunner } from "../pipeline/runner.js";
import { listChapterVersions } from "../state/chapter-workspace.js";
import { StateManager } from "../state/manager.js";
import { createInitialRuntimeState, loadRuntimeStateSnapshot } from "../state/runtime-state-store.js";
import * as atomic from "../utils/atomic-file-set.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";

const roots: string[] = [];
const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
const bookId = "tide-bell";
const opening = "潮水已经淹到窗沿。".padStart(500, "潮");
const short = opening + "\n\n" + "林青敲响了雾钟，渡船脱离浅滩。".padStart(400, "水");
const extension = "乘客交给林青一把带盐渍的钥匙，请她打开废弃闸门。".padStart(620, "盐");
const chapterTwo = "林青用钥匙开了闸，港口的另一盏灯亮了。".padStart(1660, "灯");
const redundant = "她一遍遍数螺丝，再从第一颗开始清点。".padStart(600, "数");
const finalTail = "第二艘船收到灯号，主动让出了窄水道。".padStart(620, "船");

const evidence = (content: string, chapter: number, code: string, assessment: "issue" | "resolved", quote = content.slice(0, 12)) => ({
  code, summary: code, assessment, evidence: [], targetHash: chapterReviewContentHash(content, chapter),
  sourceRefs: [{ sourceId: `chapter-${chapter}`, quote }],
});
const reviewed = (content: string, chapter: number, problem?: ReturnType<typeof evidence>, extraChecks: string[] = []) => {
  const required = [CHAPTER_CANON, CHAPTER_OUTCOME, ...(chapter === 1 ? [OPENING_QUALITY] : []), ...extraChecks];
  return { summary: "具备具体所得和自然章尾", reviewedContentHash: chapterReviewContentHash(content, chapter),
    observations: required.map(code => problem?.code === code ? problem : evidence(content, chapter, code, "resolved"))
      .concat(problem && !required.includes(problem.code) ? [problem] : []), tokenUsage: usage };
};

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const polish = vi.spyOn(ReviserAgent.prototype, "polishChapter").mockImplementation(async ({ content }) =>
    ({ revisedContent: content, wordCount: content.length, tokenUsage: usage }));
  const reader = vi.spyOn(ReaderSimulatorAgent.prototype, "simulateChapter").mockResolvedValue({
    summary: "继续追读", tokenUsage: usage, observations: [],
  });
  const root = await mkdtemp(join(tmpdir(), "inkos-autonomous-"));
  roots.push(root);
  const state = new StateManager(root);
  const bookDir = state.bookDir(bookId);
  const now = new Date().toISOString();
  await saveWorkManifest(root, createWorkManifest({ id: bookId, title: "潮钟", profileId: "longform-novel", language: "zh" }));
  await state.saveBookConfig(bookId, {
    id: bookId, title: "潮钟", genre: "航海悬疑", platform: "番茄小说", status: "active",
    targetChapters: 1, chapterWordCount: 2000, autonomousLongform: true, language: "zh", createdAt: now, updatedAt: now,
  });
  await mkdir(join(bookDir, "story", "outline"), { recursive: true });
  await mkdir(join(bookDir, "story", "runtime"), { recursive: true });
  await Promise.all(Object.entries({
    "outline/story_frame.md": "林青经营最危险的一班夜渡。",
    "outline/volume_map.md": "第1章敲钟。第2章拿到钥匙。第3章开闸。",
    "book_rules.md": "雾钟只能在涨潮时响。故事没有超能力。",
    "book_rules.json": JSON.stringify({ version: "2", prohibitions: [], enableFullCastTracking: false, allowedDeviations: [] }),
  }).map(([path, contents]) => writeFile(join(bookDir, "story", path), contents, "utf8")));
  await createInitialRuntimeState({ bookDir, language: "zh", hooks: [{ hookId: "H1", startChapter: 0,
    type: "航线", status: "deferred", lastAdvancedChapter: 0, expectedPayoff: "下一章收到钥匙", notes: "" }] });
  await state.saveChapterIndex(bookId, []);
  const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture",
    baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0 });
  const pipeline = new PipelineRunner({ projectRoot: root, client, model: "fixture" });
  const context = (chapter: number) => ({ chapter, selectedContext: [] });
  const planner = vi.spyOn(PlannerAgent.prototype, "planChapter").mockImplementation(async ({ chapterNumber, productionPlan }) => {
    const goal = productionPlan ? "林青开闸" : "林青敲钟";
    return { intent: { chapter: chapterNumber, goal }, memo: { chapter: chapterNumber, goal, body: goal, threadRefs: [] },
      intentMarkdown: goal, plannerInputs: [], runtimePath: join(bookDir, "story", "runtime", "memo.md") };
  });
  vi.spyOn(ComposerAgent.prototype, "composeChapter").mockImplementation(async ({ chapterNumber }) => ({
    contextPackage: context(chapterNumber),
    trace: { chapter: chapterNumber, selectedSources: [], contextTiers: { protectedSources: [], compressibleSources: [] },
      tokenBudget: {}, retrieval: undefined } as never,
    tracePath: join(bookDir, "story", "runtime", "trace.json"), contextPath: join(bookDir, "story", "runtime", "context.json"),
  }));
  const writer = vi.spyOn(WriterAgent.prototype, "draftChapter").mockImplementation(async ({ candidateDraft, chapterNumber, onCandidate }) => {
    const draft = { title: candidateDraft?.title ?? "潮钟", content: candidateDraft?.content ?? (chapterNumber === 1 ? short : chapterTwo), tokenUsage: usage };
    await onCandidate?.(draft);
    return draft;
  });
  const extend = vi.spyOn(WriterAgent.prototype, "continueChapter").mockResolvedValue({ content: extension, tokenUsage: usage });
  const auditor = vi.spyOn(ContinuityAuditor.prototype, "auditChapter").mockImplementation(async (_dir, content, chapter, _genre, opts) =>
    reviewed(content, chapter, undefined, [
      ...(opts.publication?.previousChapter ? [CHAPTER_TIMELINE] : []), ...(opts.publication?.excess ? [CHAPTER_LENGTH_FIT] : []),
    ]));
  const plan = vi.spyOn(PlannerAgent.prototype, "reconcileProductionPlan").mockImplementation(async ({ chapterNumber, content }) => ({
    plan: { contentHash: chapterReviewContentHash(content, chapterNumber),
      completed: [{ event: chapterNumber === 1 ? "已收到钥匙，乘客提出开闸" : "已开闸", quote: content.slice(-25) }],
      nextChapter: chapterNumber === 1 ? "直接使用钥匙开闸，跳过原计划领钥匙" : "处理灯号背后的航路变化",
      remainingStage: "乘客愿意协助通航，重新安排整个港口争夺阶段。",
      ...(chapterNumber === 1 ? { hookUpdates: [{ hookId: "H1", expectedPayoff: "开闸后追查新灯号" }] } : {}),
    },
    usage,
  }));
  const settle = vi.spyOn(WriterAgent.prototype, "settleChapterState").mockImplementation(async input => {
    const chapter = input.chapterNumber;
    const baseline = input.baselineSnapshot ?? await loadRuntimeStateSnapshot(bookDir);
    const subject = "林青";
    const summary = { chapter, title: input.title, characters: subject, events: chapter === 1 ? "鸣钟并收到钥匙" : "打开闸门",
      stateChanges: chapter === 1 ? "有钥匙，乘客信任林青" : "已用钥匙，港口通航", hookActivity: "", mood: "calm", chapterType: "progress" };
    const facts = [
      { subject, predicate: "钥匙", object: chapter === 1 ? "持有" : "已用于开闸", validFromChapter: chapter, validUntilChapter: null, sourceChapter: chapter },
      { subject, predicate: "乘客关系", object: "信任", validFromChapter: 1, validUntilChapter: null, sourceChapter: 1 },
    ];
    return { chapterNumber: chapter, title: input.title, content: input.content, wordCount: input.content.trim().length,
      postSettlement: "", runtimeStateApplied: true, tokenUsage: usage,
      runtimeStateDelta: { chapter, factOps: { upsert: [], expire: [] }, hookOps: { upsert: [], mention: [], resolve: [], defer: [] }, newHookCandidates: [], chapterSummary: summary },
      runtimeStateSnapshot: { ...baseline, manifest: { ...baseline.manifest, lastAppliedChapter: chapter },
        currentState: { chapter, facts }, chapterSummaries: { rows: [...baseline.chapterSummaries.rows, summary] } },
      updatedState: "state", updatedHooks: "hooks", updatedChapterSummaries: "summaries" };
  });
  const validator = vi.spyOn(StateValidatorAgent.prototype, "validate").mockResolvedValue({ consistent: true, reconciliationRequired: false, observations: [] });
  return { root, state, bookDir, pipeline, planner, writer, extend, auditor, plan, settle, validator, reader, polish };
}

it("polishes every reviewed chapter before reconciliation, even without a reported defect", async () => {
  const f = await fixture();
  const original = short + "\n\n" + extension;
  const polished = original.replace("敲响", "敲了");
  f.polish.mockResolvedValueOnce({ revisedContent: polished, wordCount: 1520,
    tokenUsage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } });
  const onStage = vi.fn();
  const results = await f.pipeline.writeChapters(bookId, 2, { onStage });
  expect(f.polish).toHaveBeenCalledTimes(2);
  expect(f.polish.mock.calls[0]![0]).toMatchObject({ content: original, chapterNumber: 1, title: "潮钟" });
  expect(f.polish.mock.calls[1]![0].previousEnding).toContain(extension);
  expect(f.auditor.mock.calls.map(call => call[1])).toEqual([original, polished, chapterTwo]);
  expect(f.plan.mock.calls[0]![0].content).toBe(polished);
  expect(f.settle.mock.calls[0]![0].content).toBe(polished);
  expect(results[0]).toMatchObject({ revisionApplied: true, tokenUsage: { totalTokens: 7 },
    review: { reviewedContentHash: chapterReviewContentHash(polished, 1) } });
  expect(await readFile(join(f.bookDir, "chapters", "0001_潮钟.md"), "utf8")).toContain(polished);
  expect(onStage.mock.calls).toContainEqual([1, "polish", "completed"]);
  expect(onStage.mock.calls).toContainEqual([2, "polish", "unchanged"]);
});

it("takes a remaining issue through editorial polish and rechecks the new prose before saving", async () => {
  const f = await fixture();
  const original = short + "\n\n" + extension;
  const polished = original.replace("请她打开", "请她去开");
  vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: original, wordCount: 1520 });
  f.auditor.mockImplementation(async (_dir, content, chapter) => reviewed(content, chapter,
    evidence(content, chapter, PROCEDURE_DISPLACES_SCENE, content === polished ? "resolved" : "issue", content.slice(-40))));
  f.polish.mockResolvedValueOnce({ revisedContent: polished, wordCount: 1520 });
  await f.pipeline.writeNextChapter(bookId);
  expect(f.polish.mock.calls[0]![0].findings).toContainEqual(expect.objectContaining({ code: PROCEDURE_DISPLACES_SCENE, assessment: "issue" }));
  expect(f.auditor.mock.calls.at(-1)![4].publication?.polishFollowUp).toBe(false);
  expect(f.auditor.mock.calls.at(-1)![4].priorFindings).toContainEqual(expect.objectContaining({ code: PROCEDURE_DISPLACES_SCENE }));
  expect((await f.state.loadChapterIndex(bookId))[0]!.observations.some(item => item.assessment === "issue")).toBe(false);
});

it("resumes a blocked polished chapter with only a cited repair", async () => {
  const f = await fixture();
  const edited = short + "\n\n" + extension + "\n\n她又数了一遍。";
  const fixed = edited.replace("她又数了一遍。", "她收好钥匙。");
  f.polish.mockResolvedValue({ revisedContent: edited, wordCount: 1530 });
  f.auditor.mockImplementation(async (_, c, n) => reviewed(c, n,
    c === edited ? evidence(c, n, CHAPTER_CANON, "issue", "她又数了一遍。") : undefined));
  const repair = vi.spyOn(ReviserAgent.prototype, "reviseChapter")
    .mockResolvedValueOnce({ revisedContent: edited, wordCount: 1530 })
    .mockResolvedValueOnce({ revisedContent: fixed, wordCount: 1530 });
  await expect(f.pipeline.writeChapters(bookId, 2)).rejects.toMatchObject({
    code: "CHAPTER_QUALITY_UNRESOLVED", candidatePreserved: true, pauseProduction: true,
  });
  expect(f.settle).not.toHaveBeenCalled();
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
  const candidate = JSON.parse(await readFile(join(f.root, ".inkos/chapter-revision-candidates", bookId, "1.json"), "utf8"));
  expect(candidate.content).toBe(edited);
  expect(candidate.reviewRank).toBe(100);
  expect(candidate.review.reviewedContentHash).toBe(chapterReviewContentHash(edited, 1));
  await f.pipeline.writeNextChapter(bookId, undefined, undefined, "继续");
  expect(f.polish).toHaveBeenCalledOnce();
  expect(f.writer).toHaveBeenCalledOnce();
  expect(repair).toHaveBeenCalledTimes(2);
  for (const call of repair.mock.calls) {
    expect(call[1]).toBe(edited);
    expect(call[4]).toBe("spot-fix");
    expect(call[6]?.targetLines).toEqual([{ startLine: 7, endLine: 7 }]);
  }
  expect(f.auditor.mock.calls.at(-1)![4].publication?.polishFollowUp).toBe(true);
  expect(f.settle.mock.calls[0]![0].content).toBe(fixed);
});

it("keeps the local repair if its review goes offline and resumes without editing again", async () => {
  const f = await fixture();
  const edited = short + "\n\n" + extension + "\n\n又响一遍。";
  const fixed = edited.replace("又响一遍。", "一阵沉默。");
  f.polish.mockResolvedValue({ revisedContent: edited, wordCount: 1530 });
  const repair = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: fixed, wordCount: 1530 });
  let offline = true;
  f.auditor.mockImplementation(async (_, c, n) => {
    if (c === fixed && offline) throw new Error("offline");
    return reviewed(c, n, c === edited ? evidence(c,n,CHAPTER_CANON,"issue","又响一遍。") : undefined);
  });
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toMatchObject({ code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE" });
  const saved = JSON.parse(await readFile(join(f.root, ".inkos/chapter-revision-candidates", bookId, "1.json"), "utf8"));
  expect(saved.content).toBe(fixed);
  expect(saved.review).toBeUndefined();
  expect(f.settle).not.toHaveBeenCalled();
  offline = false;
  await f.pipeline.writeNextChapter(bookId);
  expect(f.polish).toHaveBeenCalledOnce();
  expect(repair).toHaveBeenCalledOnce();
  expect(f.auditor.mock.calls.at(-1)![4].priorFindings?.map(item => item.code)).toEqual([CHAPTER_CANON]);
  expect(f.settle.mock.calls[0]![0].content).toBe(fixed);
});

it("never widens an ambiguous post-polish citation into a rewrite", async () => {
  const f = await fixture();
  const edited = short + "\n\n" + extension + "\n\n等一等。\n\n等一等。";
  f.polish.mockResolvedValue({ revisedContent: edited, wordCount: 1530 });
  const repair = vi.spyOn(ReviserAgent.prototype, "reviseChapter");
  f.auditor.mockImplementation(async (_, c, n) => reviewed(c, n,
    c === edited ? evidence(c,n,CHAPTER_CANON,"issue","等一等。") : undefined));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toMatchObject({ code: "CHAPTER_QUALITY_UNRESOLVED" });
  expect(f.polish).toHaveBeenCalledOnce();
  expect(repair).not.toHaveBeenCalled();
  expect(f.settle).not.toHaveBeenCalled();
});

it("repairs a pending chapter without publishing it and resumes the corrected text", async () => {
  const f = await fixture();
  await expect(f.pipeline.reviseDraft(bookId, 1)).rejects.toThrow("not found in index");
  f.polish.mockRejectedValueOnce(new Error("offline"));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toThrow("offline");
  const path = join(f.root, ".inkos/chapter-revision-candidates", bookId, "1.json");
  const old = JSON.parse(await readFile(path, "utf8"));
  // Existing version 2 drafts predate persisted length settings.
  delete old.lengthSpec;
  delete old.planInput;
  delete old.writingRequest;
  await writeFile(path, JSON.stringify(old), "utf8");
  const fixed = old.content.replace("敲响", "敲了");
  vi.spyOn(ComposerAgent.prototype, "selectTaskContext").mockResolvedValue({ chapter: 1, selectedContext: [] });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: fixed, wordCount: 1520 });
  await expect(f.pipeline.reviseDraft(bookId, 2)).rejects.toThrow("not found in index");
  const result = await createReviseChapterTool(f.pipeline, bookId, { language: "zh" }).execute("repair", {
    instruction: "只改敲钟这句", mode: "spot-fix",
  });
  expect(result.details).toMatchObject({ chapterNumber: 1, changed: true, candidateOnly: true, reviewedChapters: [] });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("尚未正式保存") });
  expect(revise.mock.calls[0]![1]).toBe(old.content);
  expect(revise.mock.calls[0]![6]?.instruction).toContain("只改敲钟这句");
  const saved = JSON.parse(await readFile(path, "utf8"));
  expect(saved).toMatchObject({ identity: old.identity, content: fixed });
  expect(saved.review).toBeUndefined();
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
  expect(f.settle).not.toHaveBeenCalled();
  await f.pipeline.writeNextChapter(bookId, undefined, undefined, "继续");
  expect(f.writer.mock.calls.at(-1)![0].candidateDraft?.content).toBe(fixed);
  expect(f.auditor.mock.calls.at(-1)![1]).toBe(fixed);
});

it("saves wording concerns as advice without a second edit", async () => {
  const f = await fixture();
  const repair = vi.spyOn(ReviserAgent.prototype, "reviseChapter");
  f.polish.mockImplementation(async ({ content }) => ({ revisedContent: content + "\n\n她笑了。", wordCount: 1530 }));
  f.auditor.mockImplementation(async (_, c, n) => reviewed(c, n,
    c.endsWith("她笑了。") ? evidence(c, n, "prose-readability-wording", "issue", "她笑了。") : undefined));
  await f.pipeline.writeNextChapter(bookId);
  expect(f.polish).toHaveBeenCalledOnce();
  expect(repair).not.toHaveBeenCalled();
  expect((await f.state.loadChapterIndex(bookId))[0]!.observations).toContainEqual(
    expect.objectContaining({ code: "prose-readability-wording", assessment: "observation" }));
});

it.each(["offline", "stale-review", "incomplete-review"] as const)("does not accept an unverified polish (%s)", async mode => {
  const f = await fixture();
  const original = short + "\n\n" + extension;
  const edited = original.replace("敲响", "敲了");
  if (mode === "offline") {
    f.polish.mockRejectedValueOnce(new Error("editor offline"));
  } else {
    f.polish.mockResolvedValueOnce({ revisedContent: edited, wordCount: 1520 });
    f.auditor.mockImplementation(async (_dir, content, chapter) => {
      if (content === original || mode === "stale-review") return reviewed(original, chapter);
      return { ...reviewed(content, chapter), observations: [] };
    });
  }
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toMatchObject({
    candidatePreserved: true, pauseProduction: true,
    ...(mode === "offline" ? { message: "editor offline" } : { code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE" }),
  });
  expect(f.settle).not.toHaveBeenCalled();
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
  f.auditor.mockImplementation(async (_, c, n) => reviewed(c, n));
  await f.pipeline.writeNextChapter(bookId);
  expect(f.polish).toHaveBeenCalledTimes(mode === "offline" ? 2 : 1);
  expect(f.settle.mock.calls[0]![0].content).toBe(mode === "offline" ? original : edited);
  expect(await f.state.loadChapterIndex(bookId)).toHaveLength(1);
});

it("passes prose observations to the editor and saves each measurement once", async () => {
  const f = await fixture();
  const content = ["林青看了一眼气海，灵力正在经脉里打转。", "渡船靠岸。", "“抓住绳子！”", "乘客纷纷起身。"].join("\n\n").concat("\n\n").repeat(48).trim();
  f.writer.mockResolvedValueOnce({ title: "潮钟", content });
  vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: content, wordCount: content.length });
  const result = await f.pipeline.writeNextChapter(bookId);
  expect(f.polish.mock.calls[0]![0].findings).toContainEqual(expect.objectContaining({ code: "prose-lint/inner-sensation" }));
  expect(result.review.observations.filter(item => item.code === "prose-lint/inner-sensation")).toHaveLength(1);
});

it("blind reads each chapter once and gives the next planner only advisory reader feedback", async () => {
  const f = await fixture();
  const quote = extension;
  f.reader.mockResolvedValueOnce({
    summary: "我在等开闸。", tokenUsage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
    observations: [], notes: [{ kind: "expectation", text: "等她开闸", quote, replaces: "" }],
  });
  const result = await f.pipeline.writeChapters(bookId, 2);
  expect(f.reader).toHaveBeenCalledTimes(2);
  expect(f.reader.mock.calls[0]![0]).toMatchObject({ chapterContent: short + "\n\n" + extension, chapterTitle: "潮钟", readerMemory: [] });
  expect(result[0]?.tokenUsage?.totalTokens).toBe(4);
  const second = f.reader.mock.calls[1]![0];
  expect(second.readerMemory).toContainEqual(expect.objectContaining({ kind: "expectation", text: "等她开闸", since: 1 }));
  expect(JSON.stringify(second)).not.toContain("重新安排整个港口争夺阶段");
  expect(f.planner.mock.calls[1]![0].readerFeedback).toContain("等她开闸");
  expect(f.planner.mock.calls[1]![0].readerFeedback).not.toContain("我在等开闸");
});

it("allows an active first-chapter reader to finish past 90 seconds under the worker timeout", async () => {
  const f = await fixture();
  const { signal } = new AbortController();
  await f.pipeline.runWithAbortSignal(signal, () => f.pipeline.writeNextChapter(bookId));
  // Only the operation itself should cancel a healthy stream, regardless of elapsed time.
  expect(f.reader.mock.contexts[0]).toMatchObject({ ctx: { signal: expect.any(AbortSignal) } });
  expect(Reflect.get(f.reader.mock.contexts[0]!, "ctx").signal).toBe(signal);
  expect(JSON.parse(await readFile(join(f.bookDir, readerPath(1)), "utf8")).summary).toBe("继续追读");
  expect(f.reader).toHaveBeenCalledOnce();
});

it("continues regular checks without fabricated reader memory when the reader worker times out", async () => {
  const f = await fixture();
  f.reader.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
  await f.pipeline.writeNextChapter(bookId);
  expect(f.auditor).toHaveBeenCalledOnce();
  expect(f.settle).toHaveBeenCalledOnce();
  const snapshot = JSON.parse(await readFile(join(f.bookDir, readerPath(1)), "utf8"));
  expect(snapshot.items).toEqual([]);
  expect(snapshot.summary).toBeUndefined();
});

it("rolls back a payoff with its chapter and discards the memory of an edited ancestor", async () => {
  const f = await fixture();
  f.reader.mockResolvedValueOnce({ summary: "期待开闸", observations: [], tokenUsage: usage,
    notes: [{ kind: "expectation", text: "何时开闸", quote: extension, replaces: "" }] })
    .mockResolvedValueOnce({ summary: "已兑现", observations: [], tokenUsage: usage,
      notes: [{ kind: "payoff", text: "终于开闸", quote: chapterTwo, replaces: "1-0" }] });
  await f.pipeline.writeChapters(bookId, 2);
  expect((await readReaderHistory(f.bookDir, 3)).items).toEqual([
    { kind: "payoff", text: "终于开闸", id: "1-0", since: 1, updated: 2 },
  ]);
  await f.state.rollbackToChapter(bookId, 1);
  await expect(readFile(join(f.bookDir, readerPath(2)))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readReaderHistory(f.bookDir, 2)).items[0]?.kind).toBe("expectation");
  await f.pipeline.writeNextChapter(bookId);
  await writeFile(join(f.bookDir, "chapters", "0001_潮钟.md"), "# 第1章 潮钟\n\n改稿后没有钥匙。", "utf8");
  expect((await readReaderHistory(f.bookDir, 3)).items).toEqual([]);
});

it("uses cited feedback once for a narrow edit and drops the removed draft's notes", async () => {
  const f = await fixture();
  const quote = short.split("\n\n")[1]!;
  const replacement = quote.replace("林青敲响了雾钟", "林青先敲响了雾钟");
  f.reader.mockResolvedValueOnce({
    summary: "这里看不懂", notes: [{ kind: "question", text: "为什么敲钟", quote, replaces: "" }],
    observations: [{ code: "reader-local", assessment: "issue", category: "quality", summary: "先后关系不清",
      sourceRefs: [{ sourceId: "chapter-1", quote }], evidence: [quote] }], tokenUsage: usage,
  });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockImplementation(async (_dir, content) =>
    ({ revisedContent: content.replace(quote, replacement), wordCount: 1521 }));
  await f.pipeline.writeNextChapter(bookId);
  expect(f.reader).toHaveBeenCalledOnce();
  expect(revise).toHaveBeenCalledOnce();
  expect(revise.mock.calls[0]![6]?.targetLines).toEqual([{ startLine: 3, endLine: 3 }]);
  expect(f.auditor).toHaveBeenCalledTimes(2);
  const saved = await readReaderHistory(f.bookDir, 2);
  expect(saved.previousEnding).toContain(replacement);
  expect(saved.items).toEqual([]);
  expect(await readFile(join(f.bookDir, readerPath(1)), "utf8")).not.toContain("这里看不懂");
});

it("keeps the draft title through extension and publication", async () => {
  const f = await fixture();
  const title = "潮钟";
  const [result] = await f.pipeline.writeChapters(bookId, 1);
  expect(result?.title).toBe(title);
  expect((await f.state.loadChapterIndex(bookId))[0]?.title).toBe(title);
  expect(await readFile(join(f.bookDir, "chapters", `0001_${title}.md`), "utf8")).toContain(`# 第1章 ${title}\n\n${short}\n\n${extension}`);
  expect((await loadRuntimeStateSnapshot(f.bookDir)).chapterSummaries.rows.map(row => row.title)).toEqual([title]);
});

it("continues a short draft without rewriting and consumes the reconciled stage in the next real batch chapter", async () => {
  const f = await fixture();
  const result = await createWriteChaptersTool(f.pipeline, bookId).execute("auto", {
    bookId, startChapterNumber: 1, chapterCount: 2, instruction: "写下一章",
  });
  expect(result.details).toMatchObject({ completedCount: 2, reviewedChapters: [
    { chapterNumber: 1, contentHash: chapterReviewContentHash(short + "\n\n" + extension, 1) },
    { chapterNumber: 2, contentHash: chapterReviewContentHash(chapterTwo, 2) },
  ] });
  expect(f.extend).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ content: short }), 1500, 2500);
  expect(f.auditor.mock.calls[1]?.[4].publication?.previousChapter?.trim()).toBe(short + "\n\n" + extension);
  expect(f.planner.mock.calls[1]?.[0].recentStory?.excerpt).toContain("鸣钟并收到钥匙");
  expect(f.planner.mock.calls[1]?.[0].productionPlan?.excerpt).toContain("跳过原计划领钥匙");
  expect(f.planner.mock.calls[1]?.[0].productionPlan?.excerpt).toContain("model-proposal");
  expect(f.writer.mock.calls[1]?.[0].contextPackage.selectedContext[0]?.excerpt).toContain("乘客愿意协助通航");
  const firstText = await readFile(join(f.bookDir, "chapters", "0001_潮钟.md"), "utf8");
  const secondText = await readFile(join(f.bookDir, "chapters", "0002_潮钟.md"), "utf8");
  expect(firstText).toContain(short + "\n\n" + extension);
  expect(secondText).not.toContain("交给");
  const runtime = await loadRuntimeStateSnapshot(f.bookDir);
  expect(runtime.manifest.lastAppliedChapter).toBe(2);
  expect(runtime.hooks.hooks[0]?.expectedPayoff).toBe("开闸后追查新灯号");
  expect(runtime.currentState.facts).toEqual(expect.arrayContaining([
    expect.objectContaining({ predicate: "钥匙", object: "已用于开闸" }),
    expect.objectContaining({ predicate: "乘客关系", object: "信任" }),
  ]));
  expect((await f.state.loadChapterIndex(bookId))[0]?.reviewedContentHash).toBe(chapterReviewContentHash(firstText, 1));
  const manifest = await loadWorkManifest(f.root, bookId);
  expect(manifest.artifacts.some(artifact => artifact.revisions.some(revision =>
    artifact.currentRevisionId === revision.id && revision.path.endsWith("/1/production_plan.json")))).toBe(true);
});

it("blind reads the complete chapter without reopening approval of the author-provided opening", async () => {
  const f = await fixture();
  await createWriteChaptersTool(f.pipeline, bookId).execute("approved-opening", {
    startChapterNumber: 1, instruction: "按我认可的开篇继续写第一章", approvedOpening: opening,
  });
  expect(f.reader).toHaveBeenCalledOnce();
  expect(f.writer.mock.calls[0]?.[0].approvedOpening).toBe(opening);
  expect((await f.state.loadChapterIndex(bookId))[0]).not.toHaveProperty("openingReview");
});

it("publishes a passing automatic first chapter without human approval or inherited setup instructions", async () => {
  const f = await fixture();
  const creationOnly = "只创建基础，不写任何小说正文。";
  const canon = "港口钥匙是林青亲手接过的。";
  await writeFile(join(f.bookDir, "story", "book_rules.md"), `${canon}\n${creationOnly}\n`, "utf8");
  const result = await createWriteChaptersTool(f.pipeline, bookId).execute("auto-opening", {
    startChapterNumber: 1, instruction: "全自动写第一章。",
  });
  expect(result.details).toMatchObject({ completedCount: 1 });
  expect(f.writer.mock.calls[0]?.[0].approvedOpening).toBeUndefined();
  expect(f.plan.mock.calls[0]?.[0].bookRules).toContain(canon);
  expect(f.plan.mock.calls[0]?.[0].bookRules).not.toContain(creationOnly);
  expect((await f.state.loadChapterIndex(bookId))[0]).not.toHaveProperty("openingReview");
});

it.each(["继续写这一章", "接着写", "继续生成", "继续，结尾不要解释"])("keeps manual prose on resume: %s", async request => {
  const f = await fixture();
  f.polish.mockRejectedValueOnce(new Error("offline"));
  await expect(f.pipeline.writeNextChapter(bookId, undefined, undefined, "写下一章")).rejects.toThrow("offline");
  const fixed = short.replace("敲响", "敲了") + "\n\n" + extension;
  vi.spyOn(ComposerAgent.prototype, "selectTaskContext").mockResolvedValue({ chapter: 1, selectedContext: [] });
  vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: fixed, wordCount: 1520 });
  await f.pipeline.reviseDraft(bookId, 1, "spot-fix", "只改敲钟");
  await f.pipeline.writeNextChapter(bookId, undefined, undefined, request);
  expect(f.writer.mock.calls.at(-1)![0].candidateDraft?.content).toBe(fixed);
  expect(f.settle.mock.calls[0]![0].content).toBe(fixed);
  if (request.includes("结尾")) expect(f.planner.mock.calls.at(-1)![0].externalContext).toContain("结尾不要解释");
  else expect(f.planner).toHaveBeenCalledOnce();
});

it("keeps the approved opening on an explicit restart with further instructions", async () => {
  const f = await fixture();
  f.polish.mockRejectedValueOnce(new Error("offline"));
  await expect(f.pipeline.writeChapters(bookId, 1, { approvedOpening: opening })).rejects.toThrow("offline");
  await f.pipeline.writeNextChapter(bookId, undefined, undefined, "重写第一章，结尾收短。");
  expect(f.writer.mock.calls.at(-1)![0].candidateDraft).toBeUndefined();
  expect(f.writer.mock.calls.at(-1)![0].approvedOpening).toBe(opening);
});

it("keeps an unreviewed manual edit when an opening repair fails", async () => {
  const f = await fixture();
  f.polish.mockRejectedValueOnce(new Error("offline"));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toThrow("offline");
  vi.spyOn(ComposerAgent.prototype, "selectTaskContext").mockResolvedValue({ chapter: 1, selectedContext: [] });
  const fixed = short.replace("敲响", "敲了") + "\n\n" + extension;
  vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: fixed, wordCount: 1520 });
  await f.pipeline.reviseDraft(bookId, 1, "spot-fix", "只改敲钟");
  f.writer.mockResolvedValueOnce({ title: "潮钟", content: "开篇依旧错误。", tokenUsage: usage });
  await expect(f.pipeline.writeChapters(bookId, 1, { approvedOpening: "今晚无潮。" })).rejects.toMatchObject({ code: "CHAPTER_APPROVED_OPENING_CHANGED" });
  const saved = JSON.parse(await readFile(join(f.root, ".inkos/chapter-revision-candidates", bookId, "1.json"), "utf8"));
  expect(saved.content).toBe(fixed);
  expect(saved.approvedOpening).toBe("今晚无潮。");
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
});

it("starts a fresh draft only on explicit restart", async () => {
  const f = await fixture();
  f.polish.mockRejectedValueOnce(new Error("offline"));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toThrow("offline");
  await f.pipeline.writeNextChapter(bookId, undefined, undefined, "重新生成第一章");
  expect(f.writer.mock.calls.at(-1)![0].candidateDraft).toBeUndefined();
  expect(f.planner).toHaveBeenCalledTimes(2);
});

it.each(["polish", "settlement"])("refreshes changed role cards after failure at %s", async stage => {
  const f = await fixture();
  const source = "story/roles/主要角色/林青.md";
  await mkdir(join(f.bookDir, "story/roles/主要角色"), { recursive: true });
  await writeFile(join(f.bookDir, source), "林青不会游泳。", "utf8");
  const compose = vi.mocked(ComposerAgent.prototype.composeChapter);
  const original = compose.getMockImplementation()!;
  compose.mockImplementation(async input => {
    const out = await original(input);
    return { ...out, contextPackage: { ...out.contextPackage, selectedContext: [
      { source, excerpt: await readFile(join(f.bookDir, source), "utf8"), reason: "role", protection: "protected" as const },
    ] } };
  });
  (stage === "polish" ? f.polish : f.settle).mockRejectedValueOnce(new Error("offline"));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toThrow("offline");
  await writeFile(join(f.bookDir, source), "林青是游泳教练。", "utf8");
  await f.pipeline.writeNextChapter(bookId);
  expect(f.auditor).toHaveBeenCalledTimes(2);
  expect(f.auditor.mock.calls.at(-1)![4].contextPackage.selectedContext.find(i => i.source === source)?.excerpt).toBe("林青是游泳教练。");
  expect(f.auditor.mock.calls.at(-1)![1]).toBe(short + "\n\n" + extension);
  expect(f.polish).toHaveBeenCalledTimes(stage === "polish" ? 2 : 1);
});

it("retains author length bounds on resume and accepts an explicit replacement", async () => {
  const f = await fixture();
  const work = await loadWorkManifest(f.root, bookId);
  vi.spyOn(lengthRequests, "resolveChapterLengthRequest").mockImplementation(async (_ctx, { authorRequest, fallback }) =>
    authorRequest.includes("1500") ? { ...fallback, target: 1800, minChapterLength: 1500, maxChapterLength: 1800 }
    : authorRequest.includes("1400") ? { ...fallback, target: 1600, minChapterLength: 1400, maxChapterLength: 1600 } : fallback);
  const write = (request: string) => withExecutionEvidence(() => {}, () => f.pipeline.writeNextChapter(bookId), undefined, work, request);
  f.polish.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
  await expect(write("第一章写1500到1800字")).rejects.toThrow("offline");
  await expect(write("继续")).rejects.toThrow("offline");
  expect(f.writer.mock.calls[1]![0].candidateDraft?.content).toBe(short + "\n\n" + extension);
  expect(f.writer.mock.calls[1]![0].lengthSpec).toMatchObject({ minChapterLength: 1500, maxChapterLength: 1800 });
  await write("继续，改为1400到1600字");
  expect(f.writer.mock.calls[2]![0].lengthSpec).toMatchObject({ minChapterLength: 1400, maxChapterLength: 1600 });
  expect(f.writer.mock.calls[2]![0].candidateDraft?.content).toBe(short + "\n\n" + extension);
});

it("does not replace the manuscript with a partial opening repair before review", async () => {
  const f = await fixture();
  const locked = "今晚无潮。";
  await expect(f.pipeline.writeChapters(bookId, 1, { approvedOpening: locked })).rejects.toMatchObject({ code: "CHAPTER_APPROVED_OPENING_CHANGED" });
  const path = join(f.root, ".inkos/chapter-revision-candidates", bookId, "1.json");
  const original = await readFile(path, "utf8");
  f.writer.mockResolvedValueOnce({ title: "潮钟", content: locked, tokenUsage: usage });
  f.extend.mockRejectedValueOnce(new Error("continuation offline"));
  await expect(f.pipeline.writeNextChapter(bookId, undefined, undefined, "继续")).rejects.toThrow("continuation offline");
  expect(await readFile(path, "utf8")).toBe(original);
  f.writer.mockResolvedValueOnce({ title: "潮钟", content: locked, tokenUsage: usage });
  f.extend.mockResolvedValueOnce({ content: short + "\n\n" + extension, tokenUsage: usage });
  f.auditor.mockRejectedValueOnce(new Error("review offline"));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toMatchObject({ code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE" });
  expect(await readFile(path, "utf8")).toBe(original);
});

it("repairs a rejected opening instead of replaying it on resume", async () => {
  const f = await fixture();
  const locked = "今晚无潮。";
  await expect(f.pipeline.writeChapters(bookId, 1, { approvedOpening: locked })).rejects.toMatchObject({ code: "CHAPTER_APPROVED_OPENING_CHANGED" });
  const corrected = locked + "\n\n" + short + "\n\n" + extension;
  f.writer.mockImplementationOnce(async input => {
    expect(input.approvedOpening).toBe(locked);
    expect(input.candidateDraft?.content).toBe(short + "\n\n" + extension);
    expect(input.planCorrection).toBeTruthy();
    const draft = { title: "潮钟", content: corrected, tokenUsage: usage };
    await input.onCandidate?.(draft);
    return draft;
  });
  await f.pipeline.writeNextChapter(bookId, undefined, undefined, "继续");
  expect(f.auditor.mock.calls.at(-1)![1]).toBe(corrected);
  expect(f.settle.mock.calls[0]![0].content).toBe(corrected);
});

it("holds back a chapter whose draft changed the author's approved opening", async () => {
  const f = await fixture();
  await expect(f.pipeline.writeChapters(bookId, 1, { approvedOpening: "换了一个开头。" }))
    .rejects.toMatchObject({ code: "CHAPTER_APPROVED_OPENING_CHANGED", candidatePreserved: true });
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
  expect(f.settle).not.toHaveBeenCalled();
});

it("regenerates the latest published chapter from an isolated checkpoint and keeps the accepted version on review failure", async () => {
  const f = await fixture();
  await f.pipeline.writeChapters(bookId, 2);
  const firstPath = join(f.bookDir, "chapters", "0001_潮钟.md");
  const latestPath = join(f.bookDir, "chapters", "0002_潮钟.md");
  const planPath = join(f.bookDir, productionPlanPath(2));
  const readPublished = async () => ({
    files: await Promise.all([firstPath, latestPath, planPath].map(path => readFile(path, "utf8"))),
    index: await f.state.loadChapterIndex(bookId),
    runtime: await loadRuntimeStateSnapshot(f.bookDir),
    manifest: await loadWorkManifest(f.root, bookId),
  });
  const original = await readPublished();
  f.reader.mockResolvedValueOnce({ summary: "看见夜渡靠岸", observations: [], tokenUsage: usage });
  const replacement = chapterTwo.replace("港口的另一盏灯亮了。", "两艘夜渡靠上了新码头。");
  let stagedBookDir: string | undefined;
  f.writer.mockImplementationOnce(async ({ bookDir, chapterNumber, candidateDraft, onCandidate }) => {
    stagedBookDir = bookDir;
    expect(bookDir).not.toBe(f.bookDir);
    expect(chapterNumber).toBe(2);
    expect(candidateDraft).toBeUndefined();
    expect((await loadRuntimeStateSnapshot(bookDir)).manifest.lastAppliedChapter).toBe(1);
    expect(await readFile(join(bookDir, "chapters", "0001_潮钟.md"), "utf8")).toBe(original.files[0]);
    await expect(readFile(join(bookDir, "chapters", "0002_潮钟.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const draft = { title: "临时标题", content: replacement, tokenUsage: usage };
    await onCandidate?.(draft);
    return draft;
  });
  f.auditor.mockImplementationOnce(async (_dir, content, chapter, _genre, options) => {
    expect(await readPublished()).toEqual(original);
    expect(options.publication?.previousChapter?.trim()).toBe(short + "\n\n" + extension);
    return reviewed(content, chapter, undefined, [CHAPTER_TIMELINE]);
  });

  const result = await f.pipeline.regenerateChapter(bookId, 2, "重排开闸后的渡船进港过程");
  const published = await readPublished();
  const hash = chapterReviewContentHash(replacement, 2);
  expect(result).toMatchObject({ chapterNumber: 2, changed: true, reviewedContentHash: hash });
  expect(f.reader).toHaveBeenCalledTimes(3);
  expect(f.reader.mock.calls[2]![0]).toMatchObject({ chapterTitle: "潮钟", chapterContent: replacement });
  expect(await readFile(join(f.bookDir, readerPath(2)), "utf8")).toContain("看见夜渡靠岸");
  expect(published.files[0]).toBe(original.files[0]);
  expect(published.files[1]).toContain(replacement);
  expect(published.files[1]).not.toContain("临时标题");
  expect(published.index[0]).toEqual(original.index[0]);
  expect(published.index[1]).toMatchObject({ reviewedContentHash: hash });
  expect(published.runtime.manifest.lastAppliedChapter).toBe(2);
  expect(await readProductionPlan(f.bookDir, 2, published.runtime)).toMatchObject({
    source: expect.stringContaining("/2/production_plan.json"),
    excerpt: expect.stringContaining(hash),
  });
  expect(await listChapterVersions(f.bookDir, 2)).toMatchObject([{ source: "regeneration" }]);
  await expect(readdir(stagedBookDir!)).rejects.toMatchObject({ code: "ENOENT" });

  f.writer.mockResolvedValueOnce({ title: "潮钟", content: chapterTwo, tokenUsage: usage });
  f.auditor.mockResolvedValueOnce({ unavailable: true, observations: [], summary: "审核暂不可用" });
  await expect(f.pipeline.regenerateChapter(bookId, 2)).rejects.toMatchObject({ code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE" });
  expect(await readPublished()).toEqual(published);
  expect(await listChapterVersions(f.bookDir, 2)).toHaveLength(1);
});

it("repairs a new broken reply after polish once, using line numbers to distinguish identical answers", async () => {
  const f = await fixture();
  const reply = "“那我也不去。”";
  const polished = [short, extension, reply, "“要是能多活一年呢？”", reply].join("\n\n");
  const fixed = polished.slice(0, -reply.length) + "“管事肯等我一年吗？”";
  f.polish.mockResolvedValueOnce({ revisedContent: polished, wordCount: polished.length });
  f.auditor.mockImplementation(async (_, c, n) => {
    const issue = evidence(c, n, "prose-readability-dialogue-reply", "issue", reply);
    return reviewed(c, n, c === polished ? { ...issue,
      sourceRefs: issue.sourceRefs.map(ref => ({ ...ref, startLine: 11, endLine: 11 })) } : undefined);
  });
  const repair = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({
    revisedContent: fixed, wordCount: fixed.length,
  });
  await f.pipeline.writeNextChapter(bookId);
  expect(repair).toHaveBeenCalledOnce();
  expect(repair.mock.calls[0]![6]?.targetLines).toEqual([{ startLine: 11, endLine: 11 }]);
  expect(f.settle.mock.calls[0]![0].content).toBe(fixed);
});

it("pins an ungrounded reply to its own line and rechecks the result without editing the question", async () => {
  const f = await fixture();
  const reply = "“那我也不去。”";
  const content = [short, "“要是能多活一年呢？”", reply, extension].join("\n\n");
  const corrected = content.replace(reply, "“多活一年？管事肯等我一年吗？”");
  f.writer.mockResolvedValueOnce({ title: "潮钟", content, tokenUsage: usage });
  f.auditor.mockImplementationOnce(async (_, c, n) =>
    reviewed(c, n, evidence(c, n, "prose-readability-dialogue-reply", "issue", reply)));
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({
    revisedContent: corrected, wordCount: corrected.length,
  });
  await f.pipeline.writeNextChapter(bookId);
  expect(revise).toHaveBeenCalledOnce();
  expect(revise.mock.calls[0]![6]?.targetLines).toEqual([{ startLine: 7, endLine: 7 }]);
  expect(f.auditor.mock.calls[1]?.[1]).toBe(corrected);
});

it("does not guess which repeated reply to repair or pass minor dialogue preferences to polish", async () => {
  const f = await fixture();
  const reply = "“行，给我留碗饭。”";
  const content = [short, reply, "“你先顾好你自己吧。”", reply, extension].join("\n\n");
  f.writer.mockResolvedValueOnce({ title: "潮钟", content, tokenUsage: usage });
  const code = "prose-readability-dialogue-reply";
  f.auditor.mockImplementationOnce(async (_, c, n) => {
    const audit = reviewed(c, n, evidence(c, n, code, "issue", reply));
    return { ...audit, observations: [...audit.observations,
      { ...evidence(c, n, code, "issue", "“你先顾好你自己吧。”"), assessment: "observation" as const }] };
  });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({
    revisedContent: content, wordCount: content.length,
  });
  await f.pipeline.writeNextChapter(bookId);
  expect(revise).not.toHaveBeenCalled();
  expect(f.polish.mock.calls[0]![0].findings.some(item => item.code === code)).toBe(false);
});

it("repairs a flat payoff locally without replanning a result that already happened", async () => {
  const f = await fixture();
  const replan = vi.spyOn(PlannerAgent.prototype, "planChapterMemo");
  const line = "林青敲响了雾钟，渡船脱离浅滩。";
  const change = line + "\n\n林青这才敢笑，“我这船还真叫我给救回来了”";
  f.auditor.mockImplementationOnce(async (_dir, content, chapter) =>
    reviewed(content, chapter, evidence(content, chapter, "prose-readability-payoff", "issue", line)));
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockImplementation(async (_dir, original) => ({
    revisedContent: original.replace(line, change), wordCount: 1540,
  }));
  await f.pipeline.writeNextChapter(bookId);
  expect(replan).not.toHaveBeenCalled();
  expect(revise).toHaveBeenCalledOnce();
  const call = revise.mock.calls[0]!;
  expect(call[4]).toBe("spot-fix");
  expect(call[6]?.instruction).toContain("从已有铺垫里找");
  expect(call[6]?.instruction).toContain("只改失真的那几句");
  expect(f.auditor.mock.calls[1]?.[1]).toBe(call[1].replace(line, change));
});

it("hands the whole chapter to the reviser and reviews the actually published text", async () => {
  const f = await fixture();
  const reaction = "船上有人把湿帽子揭下来，替她把灯提了过去。";
  const repeated = "刚才数过的螺丝，确实一颗也没有少。";
  const draftText = [short, redundant, reaction, repeated].join("\n\n");
  f.writer.mockImplementationOnce(async ({ onCandidate }) => {
    const draft = { title: "潮钟", content: draftText };
    await onCandidate?.(draft);
    return draft;
  });
  f.auditor.mockImplementationOnce(async (_dir, content, chapter) => {
    const finding = evidence(content, chapter, PROCEDURE_DISPLACES_SCENE, "issue", redundant);
    finding.sourceRefs.push({ sourceId: `chapter-${chapter}`, quote: repeated });
    return reviewed(content, chapter, finding);
  });
  const reviser = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockImplementation(async (_dir, original, _chapter, _issues, _mode, _genre, options) => {
    // The reviser reads the whole numbered chapter and selects its own ranges,
    // so the host pins neither a passage nor a line range here.
    expect(options?.targetText).toBeUndefined();
    expect(options?.targetLines).toBeUndefined();
    // Omission is not offered: a flagged sentence must be repaired, not deleted.
    expect(options?.cleanupQuotes).toBeUndefined();
    return { revisedContent: original.replace(redundant, finalTail).replace("\n\n" + repeated, ""), wordCount: 1520 };
  });
  const result = await f.pipeline.writeNextChapter(bookId);
  const kept = [short, finalTail, reaction].join("\n\n");
  expect(f.extend).not.toHaveBeenCalled();
  expect(reviser).toHaveBeenCalledOnce();
  expect(f.auditor.mock.calls[1]?.[1]).toBe(kept);
  expect(f.auditor.mock.calls[1]?.[4].priorFindings?.map(finding => finding.code)).toEqual([PROCEDURE_DISPLACES_SCENE]);
  expect(result.review.reviewedContentHash).toBe(chapterReviewContentHash(kept, 1));
  expect((await readFile(join(f.bookDir, "chapters", "0001_潮钟.md"), "utf8"))).toContain(kept);
});

it("keeps protected wording as advice", async () => {
  const content = short + "\n\n" + extension;
  const audit = reviewed(content, 1, evidence(content, 1, "prose-readability-clarity", "issue", opening));
  const result = await produceAutonomousChapter({
    chapter: 1, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "潮钟", content }), extend: vi.fn(), review: async () => audit,
    revise: vi.fn(), record: vi.fn(), addUsage: sum => sum, approvedOpening: opening,
  });
  expect(result.audit.observations.at(-1)?.assessment).toBe("observation");
});

it("resumes pending prose and plan across continuation wording and protects the opening", async () => {
  const f = await fixture();
  f.polish.mockRejectedValueOnce(new Error("offline"));
  await expect(f.pipeline.writeChapters(bookId, 1, { externalContext: "写下一章", approvedOpening: opening })).rejects.toThrow("offline");
  vi.spyOn(ComposerAgent.prototype, "selectTaskContext").mockResolvedValue({ chapter: 1, selectedContext: [] });
  vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: "变" + short + "\n\n" + extension, wordCount: 1521 });
  await expect(f.pipeline.reviseDraft(bookId, 1, "spot-fix", "只改结尾")).rejects.toMatchObject({ code: "CHAPTER_APPROVED_OPENING_CHANGED" });
  await f.pipeline.writeNextChapter(bookId, undefined, undefined, "继续写第一章");
  expect(f.planner).toHaveBeenCalledOnce();
  expect(f.writer.mock.calls.at(-1)![0].candidateDraft?.content).toBe(short + "\n\n" + extension);
  expect(f.writer.mock.calls.at(-1)![0].approvedOpening).toBe(opening);
});

it("keeps an author-approved opening outside the editable scope of a blocking repair", async () => {
  const content = short + "\n\n" + extension;
  const revise = vi.fn();
  const audit = reviewed(content, 1, evidence(content, 1, CHAPTER_PLAN_DEVIATION, "issue", opening));
  await expect(produceAutonomousChapter({
    chapter: 1, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "潮钟", content }), extend: vi.fn(), review: async () => audit,
    revise, record: vi.fn(), addUsage: sum => sum, approvedOpening: opening,
  })).rejects.toMatchObject({ code: "CHAPTER_QUALITY_REJECTED" });
  expect(revise).not.toHaveBeenCalled();
});

it("keeps the reviewed draft when a focused revision cannot run and no blocking issue remains", async () => {
  const content = short + "\n\n" + extension;
  const audit = reviewed(content, 1, evidence(content, 1, PROCEDURE_DISPLACES_SCENE, "issue", extension));
  // A failed revision may still return a partial rewrite; the reviewed original must win.
  const revise = vi.fn().mockResolvedValue({ revisedContent: content.replace(extension, "改写了一半。"), unavailable: "定点修订不可用，保留已通过复核的草稿：没有找到第1、2、3处的替换正文" });
  const result = await produceAutonomousChapter({
    chapter: 1, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "潮钟", content }), extend: vi.fn(), review: async () => audit,
    revise, record: vi.fn(), addUsage: sum => sum,
  });
  expect(revise).toHaveBeenCalledOnce();
  expect(result.draft.content).toBe(content);
  expect(result.audit.observations).toContainEqual(expect.objectContaining({ code: "revision-unavailable", assessment: "unavailable" }));
});

it("retries an over-wide repair on just the blocking citations, then reviews the result before saving", async () => {
  const f = await fixture();
  f.auditor.mockImplementationOnce(async (_dir, content, chapter) => {
    const audit = reviewed(content, chapter, evidence(content, chapter, CHAPTER_CANON, "issue", extension));
    audit.observations.push(evidence(content, chapter, PROCEDURE_DISPLACES_SCENE, "issue", opening));
    return audit;
  });
  const revisedContent = short + "\n\n" + finalTail;
  const reviser = vi.spyOn(ReviserAgent.prototype, "reviseChapter")
    .mockRejectedValueOnce(Object.assign(new Error("46 of 56"), { code: "CHAPTER_EDIT_SCOPE_TOO_WIDE" }))
    .mockResolvedValueOnce({ revisedContent, wordCount: 1520 });
  await f.pipeline.writeNextChapter(bookId);
  expect(reviser).toHaveBeenCalledTimes(2);
  expect(reviser.mock.calls[1]?.[3].map(issue => issue.code)).toEqual([CHAPTER_CANON]);
  expect(reviser.mock.calls[1]?.[6]?.targetLines).toEqual([{ startLine: 5, endLine: 5 }]);
  expect(f.auditor.mock.calls[1]?.[1]).toBe(revisedContent);
  expect(f.settle.mock.calls[0]?.[0].content).toBe(revisedContent);
});

it("does not bypass the half-chapter limit when the blocking citations alone are too wide", async () => {
  const content = short + "\n\n" + extension;
  const audit = reviewed(content, 1, evidence(content, 1, CHAPTER_CANON, "issue", short));
  const revise = vi.fn().mockResolvedValue({ revisedContent: content, unavailable: "范围过大",
    unavailableCause: { code: "CHAPTER_EDIT_SCOPE_TOO_WIDE" } });
  await expect(produceAutonomousChapter({
    chapter: 1, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "潮钟", content }), extend: vi.fn(), review: async () => audit,
    revise, record: vi.fn(), addUsage: sum => sum,
  })).rejects.toMatchObject({ code: "CHAPTER_REVISION_UNAVAILABLE", pauseProduction: true });
  expect(revise).toHaveBeenCalledOnce();
});

it("still stops production when a blocking issue could not be revised", async () => {
  const content = short + "\n\n" + extension;
  const audit = reviewed(content, 1, evidence(content, 1, CHAPTER_CANON, "issue", extension));
  const revise = vi.fn().mockResolvedValue({ revisedContent: content, unavailable: "定点修订不可用，保留已通过复核的草稿：没有找到第1、2、3处的替换正文" });
  await expect(produceAutonomousChapter({
    chapter: 1, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "潮钟", content }), extend: vi.fn(), review: async () => audit,
    revise, record: vi.fn(), addUsage: sum => sum,
  })).rejects.toMatchObject({ code: "CHAPTER_REVISION_UNAVAILABLE", pauseProduction: true });
  expect(revise).toHaveBeenCalledOnce();
});

it("treats a chapter plan deviation as a blocking save failure and ranks it as a strong candidate", async () => {
  const content = short + "\n\n" + extension;
  const deviation = evidence(content, 1, CHAPTER_PLAN_DEVIATION, "issue", extension);
  const audit = reviewed(content, 1, deviation);
  const revise = vi.fn().mockResolvedValue({ revisedContent: content, unavailable: "定点修订不可用" });
  const record = vi.fn();
  await expect(produceAutonomousChapter({
    chapter: 1, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "潮钟", content }), extend: vi.fn(), review: async () => audit,
    revise, record, addUsage: sum => sum,
  })).rejects.toMatchObject({ code: "CHAPTER_REVISION_UNAVAILABLE", pauseProduction: true });
  expect(revise).toHaveBeenCalledOnce();
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ content }), 100, expect.anything());
});

it("invalidates a legacy resumed review by advancing the publication review key", async () => {
  const content = chapterTwo;
  const legacy = { ...reviewed(content, 2, undefined, [CHAPTER_TIMELINE]),
    publicationReviewKey: JSON.stringify([5, chapterReviewContentHash(short, 1), null]) };
  const review = vi.fn(async () => reviewed(content, 2, undefined, [CHAPTER_TIMELINE]));
  await produceAutonomousChapter({ chapter: 2, length: { target: 2000, countingMode: "zh_chars" as const },
    previousChapter: short, initial: async () => ({ title: "开闸", content }), extend: vi.fn(),
    review, revise: vi.fn(), record: vi.fn(), addUsage: (sum: typeof usage) => sum,
    resumedReview: legacy });
  expect(review).toHaveBeenCalledTimes(1);
});

it("sends the safer original to the editor when local cleanup introduces a canon violation", async () => {
  const f = await fixture();
  const original = [short, redundant, extension].join("\n\n");
  const rejected = original.replace(redundant, finalTail);
  f.writer.mockImplementationOnce(async ({ onCandidate }) => {
    const draft = { title: "潮钟", content: original };
    await onCandidate?.(draft);
    return draft;
  });
  f.auditor.mockImplementationOnce(async (_dir, content, chapter) =>
    reviewed(content, chapter, evidence(content, chapter, PROCEDURE_DISPLACES_SCENE, "issue", redundant)));
  f.auditor.mockImplementationOnce(async (_dir, content, chapter) =>
    reviewed(content, chapter, evidence(content, chapter, CHAPTER_CANON, "issue", finalTail)));
  vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValueOnce({ revisedContent: rejected, wordCount: 2140 });
  const polished = original.replace(redundant, "林青拧紧了最后一颗螺丝。");
  f.polish.mockResolvedValueOnce({ revisedContent: polished, wordCount: 1530 });

  const result = await f.pipeline.writeNextChapter(bookId);

  expect(f.auditor.mock.calls.map(call => call[1])).toEqual([original, rejected, polished]);
  expect(f.polish.mock.calls[0]![0].content).toBe(original);
  expect(f.settle.mock.calls[0]?.[0].content).toBe(polished);
  expect(result.review.reviewedContentHash).toBe(chapterReviewContentHash(polished, 1));
  expect(result.review.observations).not.toContainEqual(expect.objectContaining({ code: PROCEDURE_DISPLACES_SCENE, assessment: "issue" }));
  expect(result.review.observations).toContainEqual(expect.objectContaining({ code: "revision-reverted" }));
  expect(result.revisionApplied).toBe(true);
  expect(await readFile(join(f.bookDir, "chapters", "0001_潮钟.md"), "utf8")).toContain(polished);
});

it("stops the batch on a repeated core-setting violation and preserves the stronger rejected candidate", async () => {
  const f = await fixture();
  f.auditor.mockImplementation(async (_dir, content, chapter) => {
    const result = reviewed(content, chapter, evidence(content, chapter, CHAPTER_CANON, "issue", extension));
    if (content.includes(finalTail)) result.observations.push(evidence(content, chapter, "new-regression", "issue", finalTail));
    return result;
  });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockImplementation(async (_dir, content) => ({
    revisedContent: content + "\n\n" + finalTail, wordCount: 2140,
  }));
  const statePath = join(f.bookDir, "story", "state", "current_state.json");
  const before = await readFile(statePath);
  const onChapterComplete = vi.fn();
  await expect(f.pipeline.writeChapters(bookId, 2, { onChapterComplete })).rejects.toMatchObject({
    code: "CHAPTER_QUALITY_REJECTED", pauseProduction: true, candidatePreserved: true, recovery: { parameters: { chapterCount: 2 } },
  });
  expect(f.auditor).toHaveBeenCalledTimes(2);
  expect(revise).toHaveBeenCalledOnce();
  expect(onChapterComplete).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
  expect(f.settle).not.toHaveBeenCalled();
  expect(await readFile(statePath)).toEqual(before);
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
  await expect(readFile(join(f.bookDir, productionPlanPath(1)))).rejects.toMatchObject({ code: "ENOENT" });
  const candidate = JSON.parse(await readFile(join(f.root, ".inkos", "chapter-revision-candidates", bookId, "1.json"), "utf8"));
  expect(candidate.content).toBe(short + "\n\n" + extension);
});

it("retains a reviewed candidate when the publication boundary fails and resumes the same prose", async () => {
  const f = await fixture();
  const commit = atomic.commitAtomicFileSet;
  let failed = false;
  vi.spyOn(atomic, "commitAtomicFileSet").mockImplementation(files => commit({ ...files,
    renameFile: async (from, to) => {
      if (!failed && from.includes("staged") && to.endsWith("production_plan.json")) {
        failed = true;
        throw new Error("injected publication failure");
      }
      await rename(from, to);
    },
  }));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toMatchObject({ message: "injected publication failure", candidatePreserved: true });
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
  expect((await loadRuntimeStateSnapshot(f.bookDir)).manifest.lastAppliedChapter).toBe(0);
  expect((await readdir(join(f.bookDir, "chapters"))).filter(file => file.endsWith(".md"))).toEqual([]);
  await f.pipeline.writeNextChapter(bookId);
  // The accepted prose resumes with its own plan: no second planning, drafting or review.
  expect(f.planner).toHaveBeenCalledOnce();
  expect(f.writer).toHaveBeenCalledOnce();
  expect(f.extend).toHaveBeenCalledOnce();
  expect(f.auditor).toHaveBeenCalledOnce();
  expect(f.plan).toHaveBeenCalledTimes(2);
  expect(f.reader).toHaveBeenCalledOnce();
  expect(f.settle.mock.calls[1]?.[0].content).toBe(short + "\n\n" + extension);
  expect((await loadRuntimeStateSnapshot(f.bookDir)).manifest.lastAppliedChapter).toBe(1);
  await expect(readFile(join(f.bookDir, productionPlanPath(1)), "utf8")).resolves.toContain("跳过原计划领钥匙");
});

it("resumes a chapter that passed the final check when plan reconciliation is truncated", async () => {
  const f = await fixture();
  f.plan.mockRejectedValueOnce(Object.assign(new Error("Worker output reached the configured model output limit"), { code: "MODEL_OUTPUT_LIMIT" }));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toMatchObject({ code: "MODEL_OUTPUT_LIMIT", candidatePreserved: true });
  const candidateFile = join(f.root, ".inkos", "chapter-revision-candidates", bookId, "1.json");
  expect(JSON.parse(await readFile(candidateFile, "utf8")).accepted).toMatchObject({ revisionApplied: true });
  expect(f.settle).not.toHaveBeenCalled();

  await f.pipeline.writeNextChapter(bookId);
  expect(f.planner).toHaveBeenCalledOnce();
  expect(f.writer).toHaveBeenCalledOnce();
  expect(f.extend).toHaveBeenCalledOnce();
  expect(f.auditor).toHaveBeenCalledOnce();
  expect(f.plan.mock.calls[1]?.[0].content).toBe(short + "\n\n" + extension);
  expect(f.polish).toHaveBeenCalledOnce();
  expect((await loadRuntimeStateSnapshot(f.bookDir)).manifest.lastAppliedChapter).toBe(1);
  await expect(readFile(candidateFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

it("plans and reviews again when the sources behind an accepted candidate change", async () => {
  const f = await fixture();
  f.plan.mockRejectedValueOnce(Object.assign(new Error("Worker output reached the configured model output limit"), { code: "MODEL_OUTPUT_LIMIT" }));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toMatchObject({ code: "MODEL_OUTPUT_LIMIT" });
  await writeFile(join(f.bookDir, "story", "book_rules.md"), "雾钟只能在退潮时响。故事没有超能力。", "utf8");
  await f.pipeline.writeNextChapter(bookId);
  expect(f.planner).toHaveBeenCalledTimes(2);
  expect(f.writer).toHaveBeenCalledOnce();
  expect(f.polish).toHaveBeenCalledOnce();
  expect(f.auditor).toHaveBeenCalledTimes(2);
  expect(f.auditor.mock.calls[1]![4].contextPackage.selectedContext).toContainEqual(
    expect.objectContaining({ source: "story/book_rules.md", excerpt: expect.stringContaining("退潮") }));
  expect((await loadRuntimeStateSnapshot(f.bookDir)).manifest.lastAppliedChapter).toBe(1);
});

it("reports a mid-paragraph stop in a saved chapter as a current issue only once", async () => {
  const f = await fixture();
  await f.pipeline.writeNextChapter(bookId);
  const badLine = "她低头看了一眼。钥匙还在。";
  await writeFile(join(f.bookDir, "chapters", "0001_潮钟.md"), "# 第1章 潮钟\n\n" + badLine, "utf8");
  const review = await f.pipeline.reviewChapter(bookId, 1);
  expect(review.observations.filter(item => item.code.endsWith("mid-paragraph-stop"))).toMatchObject([{
    assessment: "issue", targetHash: review.reviewedContentHash, sourceRefs: [{ quote: badLine }],
  }]);
});

it("repairs mid-paragraph stops after an approved opening without touching the opening", async () => {
  const f = await fixture();
  const approvedOpening = "天快亮了。潮水已经淹到窗沿。";
  const badLine = "她低头看了一眼。钥匙还在。";
  const original = [approvedOpening, badLine, chapterTwo].join("\n\n");
  const fixed = original.replace(badLine, "她低头看了一眼，钥匙还在。");
  f.writer.mockResolvedValueOnce({ title: "潮钟", content: original, tokenUsage: usage });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: fixed, wordCount: 1700 });
  await f.pipeline.writeChapters(bookId, 1, { approvedOpening });
  expect(revise.mock.calls[0]?.[3]).toMatchObject([{
    code: "prose-readability-lint-mid-paragraph-stop", sourceRefs: [{ quote: badLine }],
  }]);
  expect(f.settle.mock.calls[0]?.[0].content).toBe(fixed);
  expect(f.polish.mock.calls[0]?.[0].findings.some(item => item.code.endsWith("mid-paragraph-stop"))).toBe(false);
});

it("records a persistent prose lint warning without blocking publication", async () => {
  const f = await fixture();
  const content = "林青敲响了雾钟，渡船脱离浅滩。".padStart(1800, "潮") + "\n\n一切才刚刚开始。";
  f.writer.mockImplementation(async ({ candidateDraft, onCandidate }) => {
    const draft = { title: "潮钟", content: candidateDraft?.content ?? content, tokenUsage: usage };
    await onCandidate?.(draft);
    return draft;
  });
  vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockResolvedValue({ revisedContent: content, wordCount: 1810 });
  await f.pipeline.writeNextChapter(bookId);
  expect((await f.state.loadChapterIndex(bookId))[0]!.observations).toContainEqual(
    expect.objectContaining({ code: "prose-readability-lint-closing-formula", assessment: "observation" }));
});

it.each([[900, "short"], [2600, "long"]] as const)("records a natural length exception at %s characters", async (size, type) => {
  const content = "林青走进潮里又走了出来。".padEnd(size, "潮");
  const extend = vi.fn().mockResolvedValue({ reason: "此处已自然收住", tokenUsage: usage });
  const result = await produceAutonomousChapter({ chapter: 2, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "尾声", content }), extend,
    review: async (prose, publication) => reviewed(prose, 2, undefined, publication.excess ? [CHAPTER_LENGTH_FIT] : []),
    revise: vi.fn(), record: vi.fn(), addUsage: sum => sum });
  expect(result.draft.content).toBe(content);
  expect(extend).toHaveBeenCalledTimes(type === "short" ? 1 : 0);
  expect(result.audit.observations).toContainEqual(expect.objectContaining({ code: `chapter-length-${type}-exception` }));
});


it("leaves official state unchanged when the reviewed prose cannot settle", async () => {
  const f = await fixture();
  f.validator.mockResolvedValue({ consistent: false, reconciliationRequired: true, observations: [
    { code: "wrong-balance", summary: "资源收支无法核对", evidence: [] },
  ] });
  await expect(f.pipeline.writeChapters(bookId, 2)).rejects.toMatchObject({
    message: "资源收支无法核对", pauseProduction: true, candidatePreserved: true,
  });
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
  expect((await loadRuntimeStateSnapshot(f.bookDir)).manifest.lastAppliedChapter).toBe(0);
  await expect(readFile(join(f.bookDir, productionPlanPath(1)))).rejects.toMatchObject({ code: "ENOENT" });
});

it("ends a longer requested range when the story concludes", async () => {
  const f = await fixture();
  f.plan.mockImplementationOnce(async ({ chapterNumber, content }) => ({
    plan: { contentHash: chapterReviewContentHash(content, chapterNumber),
      completed: [{ event: "渡船安全抵港", quote: content.slice(-25) }],
      nextChapter: "", remainingStage: "", concludesWork: true },
    usage,
  }));
  const result = await f.pipeline.writeChapters(bookId, 3);
  expect(result).toHaveLength(1);
  expect(result[0]?.workCompleted).toBe(true);
  expect((await f.state.loadBookConfig(bookId)).status).toBe("completed");
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toMatchObject({ code: "WORK_ALREADY_COMPLETED" });
});

it("rejects a review whose evidence belongs to a different prose version", async () => {
  const f = await fixture();
  f.auditor.mockResolvedValue(reviewed(short, 1));
  await expect(f.pipeline.writeNextChapter(bookId)).rejects.toMatchObject({
    code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE", candidatePreserved: true,
  });
  expect(f.settle).not.toHaveBeenCalled();
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
});


it("compresses a long chapter and rechecks the actual revised prose before publication", async () => {
  const f = await fixture();
  const content = short + "\n\n" + extension + "\n\n" + redundant.repeat(2) + "\n这是重复收尾。";
  const existing = short + "\n\n" + extension;
  const tail = content.slice(existing.length).trim();
  f.writer.mockImplementationOnce(async ({ onCandidate }) => {
    const draft = { title: "潮钟", content };
    await onCandidate?.(draft);
    return draft;
  });
  f.auditor.mockImplementationOnce(async (_dir, prose, chapter, _genre, options) => {
    expect(options.publication?.excess).toEqual({ actual: prose.replace(/\s/gu, "").length, maximum: 2500 });
    return reviewed(prose, chapter, evidence(prose, chapter, CHAPTER_LENGTH_FIT, "issue", tail), [CHAPTER_LENGTH_FIT]);
  });
  const revise = vi.spyOn(ReviserAgent.prototype, "reviseChapter").mockImplementationOnce(async (_dir, _prose, _ch, _issues, _mode, _genre, options) => {
    // A length miss needs room the cited passage may not have; the reviser
    // picks that wider range itself from the whole chapter.
    expect(options?.targetText).toBeUndefined();
    expect(options?.targetLines).toBeUndefined();
    return { revisedContent: existing, wordCount: 1520 };
  });
  const result = await f.pipeline.writeNextChapter(bookId);
  expect(revise).toHaveBeenCalledOnce();
  expect(f.auditor.mock.calls[1]?.[4].publication?.excess).toBeUndefined();
  expect(result.review.observations.some(item => item.code === "chapter-length-long-exception")).toBe(false);
  expect((await f.state.loadChapterIndex(bookId))[0]?.reviewedContentHash).toBe(chapterReviewContentHash(existing, 1));
});

it("does not reuse a legacy generic review as approval for a long chapter", async () => {
  const content = ("夜渡接通后，居民会议决定重新按时间公布停航消息。").padEnd(2610, "夜");
  const old = reviewed(content, 2);
  const review = vi.fn(async () => old);
  await expect(produceAutonomousChapter({ chapter: 2, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "尾声", content }), extend: vi.fn(), resumedReview: old,
    review, revise: vi.fn(), record: vi.fn(), addUsage: sum => sum   })).rejects.toMatchObject({ code: "CHAPTER_QUALITY_REVIEW_UNAVAILABLE" });
  // An incomplete answer is asked once more before production pauses.
  expect(review).toHaveBeenCalledTimes(2);
});

it("reuses a reviewed candidate only while the preceding chapter's chronology source is unchanged", async () => {
  const content = chapterTwo;
  const record = vi.fn();
  const review = vi.fn(async () => reviewed(content, 2, undefined, [CHAPTER_TIMELINE]));
  const input = { chapter: 2, length: { target: 2000, countingMode: "zh_chars" as const },
    initial: async () => ({ title: "开闸", content }), extend: vi.fn(), review, revise: vi.fn(),
    record, addUsage: (sum: typeof usage) => sum, previousChapter: short };
  await produceAutonomousChapter(input);
  const resumedReview = record.mock.calls[0]?.[2];
  await produceAutonomousChapter({ ...input, resumedReview });
  expect(review).toHaveBeenCalledTimes(1);
  await produceAutonomousChapter({ ...input, resumedReview, previousChapter: short + extension });
  expect(review).toHaveBeenCalledTimes(2);
});

it("leaves the repair scope to the reviser and rechecks the published prose", async () => {
  const anchor = "昨夜她接到了渡船班次变更的通知。";
  const wrong = "几天前那份通知送来时，她就有了这个念头。";
  const revisedContent = anchor + "\n\n" + chapterTwo + "\n\n收到通知时，她就有了这个念头。";
  const initialContent = anchor + "\n\n" + chapterTwo + "\n\n" + wrong;
  const finding = evidence(initialContent, 2, CHAPTER_TIMELINE, "issue", wrong);
  finding.sourceRefs.push({ sourceId: "chapter-2", quote: anchor });
  const review = vi.fn(async (content: string) => reviewed(content, 2,
    content === initialContent ? finding : undefined, [CHAPTER_TIMELINE]));
  const revise = vi.fn(async () => ({ revisedContent }));
  const result = await produceAutonomousChapter({ chapter: 2, length: { target: 2000, countingMode: "zh_chars" },
    previousChapter: short, initial: async () => ({ title: "开闸", content: initialContent }), extend: vi.fn(),
    review, revise, record: vi.fn(), addUsage: sum => sum });
  // The finding reaches the reviser with its cited lines; how far the repair
  // has to reach is the reviser's call, not a host-pinned range.
  expect(revise).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: initialContent }), [finding], undefined, undefined);
  expect(result.draft.content).toBe(revisedContent);
  expect(result.audit.reviewedContentHash).toBe(chapterReviewContentHash(revisedContent, 2));
});

it("publishes after a revision when only non-blocking polish remains", async () => {
  const content = short + "\n\n" + extension;
  const polish = evidence(content, 1, "prose-readability-notice", "issue", extension);
  const first = reviewed(content, 1, polish);
  const clean = reviewed(content, 1);
  const revise = vi.fn().mockResolvedValue({ revisedContent: content });
  const review = vi.fn(async (_prose: string, _publication: unknown, prior?: readonly { code: string }[]) =>
    prior?.length ? clean : first);
  const result = await produceAutonomousChapter({
    chapter: 1, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "潮钟", content }), extend: vi.fn(), review,
    revise, record: vi.fn(), addUsage: sum => sum,
  });
  expect(revise).toHaveBeenCalledOnce();
  expect(result.draft.content).toBe(content);
  expect(result.audit.observations.some(item => item.code === "prose-readability-notice")).toBe(false);
});

it("runs a second revision when the first one makes progress and publishes the result", async () => {
  const content = short + "\n\n" + extension;
  const first = reviewed(content, 1, evidence(content, 1, CHAPTER_CANON, "issue", extension));
  first.observations.push(evidence(content, 1, CHAPTER_OUTCOME, "issue", extension));
  const second = reviewed(content, 1, evidence(content, 1, CHAPTER_CANON, "issue", extension));
  const clean = reviewed(content, 1);
  const revise = vi.fn().mockResolvedValue({ revisedContent: content });
  const passes = [first, second, clean];
  const review = vi.fn(async () => passes[Math.min(review.mock.calls.length - 1, passes.length - 1)]!);
  const result = await produceAutonomousChapter({
    chapter: 1, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "潮钟", content }), extend: vi.fn(), review,
    revise, record: vi.fn(), addUsage: sum => sum,
  });
  expect(revise).toHaveBeenCalledTimes(2);
  expect(result.audit.observations.some(item => item.assessment === "issue")).toBe(false);
});

it.each([true, false])("rechecks a new contradiction after one repair on verified lines (fixed: %s)", async (corrected) => {
  const original = [short, extension, "三晚都归我？"].join("\n\n");
  const first = original.replace("三晚都归我？", "这三晚都得来？");
  const second = first.replace("这三晚都得来？", "明晚后天都不用来。");
  const fixed = first.replace("这三晚都得来？", "明后两晚照旧，初四卯时验气。");
  const review = vi.fn(async (content: string) => {
    if (content === fixed) return reviewed(content, 1);
    const result = reviewed(content, 1, evidence(content, 1, OPENING_QUALITY, "issue", content.split("\n").at(-1)!));
    if (content === original || content === second) result.observations.push(evidence(content, 1, PROCEDURE_DISPLACES_SCENE, "issue", extension));
    if (content === second) result.observations.push(evidence(content, 1, CHAPTER_CANON, "issue", "明晚后天都不用来。"));
    return result;
  });
  const revise = vi.fn().mockResolvedValueOnce({ revisedContent: first }).mockResolvedValueOnce({ revisedContent: second })
    .mockResolvedValueOnce({ revisedContent: corrected ? fixed : second });
  const result = produceAutonomousChapter({
    chapter: 1, length: { target: 2000, countingMode: "zh_chars" },
    initial: async () => ({ title: "值夜", content: original }), extend: vi.fn(), review,
    revise, record: vi.fn(), addUsage: sum => sum,
  });
  if (corrected) expect((await result).audit.reviewedContentHash).toBe(chapterReviewContentHash(fixed, 1));
  else await expect(result).rejects.toMatchObject({ code: "CHAPTER_QUALITY_REJECTED", pauseProduction: true });
  expect(revise).toHaveBeenCalledTimes(3);
  expect(revise.mock.calls[2]?.[1].map((item: { code: string }) => item.code)).toEqual([OPENING_QUALITY, CHAPTER_CANON]);
  expect(revise.mock.calls[2]?.[3]).toEqual([{ startLine: 7, endLine: 7 }]);
  expect(review.mock.calls.map(call => call[0])).toEqual([original, first, second, corrected ? fixed : second]);
});

it("saves a newer candidate with the same review rank when it is no further from the length bounds", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-candidate-"));
  roots.push(root);
  const lengthSpec = { target: 2000, countingMode: "zh_chars" as const, minChapterLength: 1500, maxChapterLength: 2500 };
  const input = { projectRoot: root, bookId, chapterNumber: 1, source: "源稿", authorRequest: "写下一章", lengthSpec };
  const first = await chapterRevisionCandidate(input);
  await first.record("甲".repeat(1600), undefined, 101);
  const second = await chapterRevisionCandidate(input);
  await second.record("乙".repeat(2000), undefined, 101);
  const third = await chapterRevisionCandidate(input);
  expect(third.current()?.content).toBe("乙".repeat(2000));
  // A worse distance at the same rank still loses to the saved candidate.
  await third.record("丙".repeat(1400), undefined, 101);
  expect(third.current()?.content).toBe("乙".repeat(2000));
});

it("records the verified author request rather than treating delegated wording or a plan as author approval", async () => {
  const f = await fixture();
  const request = "请继续写一章，保持现实题材。";
  vi.spyOn(lengthRequests, "resolveChapterLengthRequest").mockImplementation(async (_ctx, input) => input.fallback);
  const work = await loadWorkManifest(f.root, bookId);
  const tool = createWriteChaptersTool(f.pipeline, bookId);
  await withExecutionEvidence(() => {}, () => tool.execute("author-source", { bookId, startChapterNumber: 1, chapterCount: 1,
    instruction: "把这章写成主角拥有超能力。",
  }), undefined, work, request);
  expect(f.planner.mock.calls[0]?.[0].externalContext).toBe(request);
  expect((await f.state.loadChapterIndex(bookId))[0]?.productionSources).toEqual({
    authorRequest: request, workingPlan: "model-proposal", review: "automatic-review",
  });
});
