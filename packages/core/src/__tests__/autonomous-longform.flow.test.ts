import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CHAPTER_CANON, CHAPTER_CAUSALITY, CHAPTER_LENGTH_FIT, CHAPTER_OUTCOME, CHAPTER_PLAN_DEVIATION, CHAPTER_TIMELINE, ContinuityAuditor, OPENING_QUALITY, PROCEDURE_DISPLACES_SCENE } from "../agents/continuity.js";
import * as lengthRequests from "../agents/chapter-length-request.js";
import { ComposerAgent } from "../agents/composer.js";
import { PlannerAgent } from "../agents/planner.js";
import { ReviserAgent } from "../agents/reviser.js";
import { StateValidatorAgent } from "../agents/state-validator.js";
import { WriterAgent } from "../agents/writer.js";
import { withExecutionEvidence } from "../harness/execution-evidence.js";
import { createWriteChaptersTool } from "../harness/tools/longform-production.js";
import { createWorkManifest, loadWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { createLLMClient } from "../llm/provider.js";
import { produceAutonomousChapter } from "../pipeline/autonomous-chapter.js";
import * as openingReviewModule from "../pipeline/opening-review.js";
import { productionPlanPath, readProductionPlan } from "../pipeline/production-plan.js";
import { PipelineRunner } from "../pipeline/runner.js";
import { listChapterVersions } from "../state/chapter-workspace.js";
import { StateManager } from "../state/manager.js";
import { createInitialRuntimeState, loadRuntimeStateSnapshot } from "../state/runtime-state-store.js";
import * as atomic from "../utils/atomic-file-set.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { chapterOpeningHash } from "../utils/chapter-opening.js";

const roots: string[] = [];
const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
const bookId = "tide-bell";
const opening = "潮水已经淹到窗沿。".padEnd(500, "潮");
const short = opening + "\n\n" + "林青敲响了雾钟，渡船脱离浅滩。".padEnd(400, "水");
const extension = "乘客交给林青一把带盐渍的钥匙，请她打开废弃闸门。".padEnd(620, "盐");
const chapterTwo = "林青用钥匙开了闸。港口的另一盏灯亮了。".padEnd(1660, "灯");
const redundant = "她一遍遍数螺丝，再从第一颗开始清点。".padEnd(600, "数");
const finalTail = "第二艘船收到灯号，主动让出了窄水道。".padEnd(620, "船");
const openingFinding = { assessment: "adequate" as const, evidence: "潮水已经淹到窗沿。", reason: "The opening threat is clear, but I would stop here." };
const openingChecks = {
  naturalness: openingFinding, immersion: openingFinding, voice: openingFinding, premise: openingFinding,
  payoff: openingFinding, momentum: openingFinding, prose: openingFinding,
};

const evidence = (content: string, chapter: number, code: string, assessment: "issue" | "resolved", quote = content.slice(0, 12)) => ({
  code, summary: code, assessment, evidence: [], targetHash: chapterReviewContentHash(content, chapter),
  sourceRefs: [{ sourceId: `chapter-${chapter}`, quote }],
});
const reviewed = (content: string, chapter: number, problem?: ReturnType<typeof evidence>, extraChecks: string[] = []) => {
  const required = [CHAPTER_CANON, CHAPTER_CAUSALITY, CHAPTER_OUTCOME, ...(chapter === 1 ? [OPENING_QUALITY] : []), ...extraChecks];
  return { summary: "具备具体所得和自然章尾", reviewedContentHash: chapterReviewContentHash(content, chapter),
    observations: required.map(code => problem?.code === code ? problem : evidence(content, chapter, code, "resolved"))
      .concat(problem && !required.includes(problem.code) ? [problem] : []), tokenUsage: usage };
};

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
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
    "texture_bank.md": "# Texture bank",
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
  // Chapter one is blind-reviewed as a complete chapter by default; individual tests override this.
  vi.spyOn(openingReviewModule, "reviewChapterOpening").mockImplementation(async (_ctx, content) => ({
    summary: "The first chapter reads as one complete reading experience.", verdict: "pass" as const,
    reading: { assessment: "strong" as const, evidence: content.slice(0, 10), reason: "想继续读下一章。" },
    checks: openingChecks, contentHash: chapterOpeningHash(content, "zh"),
  }));
  return { root, state, bookDir, pipeline, planner, writer, extend, auditor, plan, settle, validator };
}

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

it("passes author-approved prose through the chapter tool and binds the opening review to the saved draft", async () => {
  const f = await fixture();
  const content = short + "\n\n" + extension;
  const reader = vi.spyOn(openingReviewModule, "reviewChapterOpening").mockResolvedValue({
    summary: "The next action is predictable to this reader.", verdict: "revise",
    checks: openingChecks, contentHash: chapterOpeningHash(content, "zh"),
  });
  await createWriteChaptersTool(f.pipeline, bookId).execute("approved-opening", {
    startChapterNumber: 1, instruction: "按我认可的开篇继续写第一章", approvedOpening: opening,
  });
  expect(f.writer.mock.calls[0]?.[0].approvedOpening).toBe(opening);
  expect(reader).toHaveBeenCalledExactlyOnceWith(expect.anything(), content, "zh");
  expect((await f.state.loadChapterIndex(bookId))[0]?.openingReview).toMatchObject({
    verdict: "revise", contentHash: chapterOpeningHash(content, "zh"),
  });
});

it("publishes a passing automatic first chapter without human approval or inherited setup instructions", async () => {
  const f = await fixture();
  const content = short + "\n\n" + extension;
  const creationOnly = "只创建基础，不写任何小说正文。";
  const canon = "港口钥匙是林青亲手接过的。";
  await writeFile(join(f.bookDir, "story", "book_rules.md"), `${canon}\n${creationOnly}\n`, "utf8");
  const reader = vi.spyOn(openingReviewModule, "reviewChapterOpening").mockResolvedValue({
    summary: "The first chapter gives the reader a reason to continue.", verdict: "pass",
    checks: openingChecks, contentHash: chapterOpeningHash(content, "zh"),
  });
  const result = await createWriteChaptersTool(f.pipeline, bookId).execute("auto-opening", {
    startChapterNumber: 1, instruction: "全自动写第一章。",
  });
  expect(result.details).toMatchObject({ completedCount: 1 });
  expect(reader).toHaveBeenCalledExactlyOnceWith(expect.anything(), content, "zh");
  expect(f.writer.mock.calls[0]?.[0].approvedOpening).toBeUndefined();
  expect(f.plan.mock.calls[0]?.[0].bookRules).toContain(canon);
  expect(f.plan.mock.calls[0]?.[0].bookRules).not.toContain(creationOnly);
  expect((await f.state.loadChapterIndex(bookId))[0]?.openingReview?.verdict).toBe("pass");
});

it("publishes an adequate first chapter that the blind reader would not recommend", async () => {
  const f = await fixture();
  const content = short + "\n\n" + extension;
  const reader = vi.spyOn(openingReviewModule, "reviewChapterOpening").mockResolvedValue({
    summary: "The next action is predictable to this reader.", verdict: "revise",
    reading: openingFinding,
    checks: openingChecks, contentHash: chapterOpeningHash(content, "zh"),
  });
  const result = await f.pipeline.writeChapters(bookId, 1);
  expect(result).toHaveLength(1);
  expect(reader).toHaveBeenCalledExactlyOnceWith(expect.anything(), content, "zh");
  expect((await f.state.loadChapterIndex(bookId))[0]?.openingReview?.verdict).toBe("revise");
});

it("preserves the autonomous candidate when the blind reader reports a material issue", async () => {
  const f = await fixture();
  const content = short + "\n\n" + extension;
  const reader = vi.spyOn(openingReviewModule, "reviewChapterOpening").mockResolvedValue({
    summary: "A specific problem breaks the reading experience.", verdict: "revise",
    reading: { ...openingFinding, assessment: "material_issue" },
    checks: openingChecks, contentHash: chapterOpeningHash(content, "zh"),
  });
  await expect(f.pipeline.writeChapters(bookId, 1))
    .rejects.toMatchObject({ code: "CHAPTER_QUALITY_REJECTED", candidatePreserved: true, pauseProduction: true });
  expect(reader).toHaveBeenCalledExactlyOnceWith(expect.anything(), content, "zh");
  expect(await f.state.loadChapterIndex(bookId)).toEqual([]);
  expect(f.settle).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(join(f.root, ".inkos/chapter-revision-candidates", bookId, "1.json"), "utf8")).content).toBe(content);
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

it("keeps an author-approved opening outside the editable scope of a causal repair", async () => {
  const content = short + "\n\n" + extension;
  const revise = vi.fn();
  const causalDetail = evidence(content, 1, `${CHAPTER_CAUSALITY}-unsupported-action`, "issue", opening);
  const audit = reviewed(content, 1, evidence(content, 1, CHAPTER_CAUSALITY, "issue", opening));
  audit.observations.push(causalDetail);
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
    publicationReviewKey: JSON.stringify([4, chapterReviewContentHash(short, 1), null]) };
  const review = vi.fn(async () => reviewed(content, 2, undefined, [CHAPTER_TIMELINE]));
  await produceAutonomousChapter({ chapter: 2, length: { target: 2000, countingMode: "zh_chars" as const },
    previousChapter: short, initial: async () => ({ title: "开闸", content }), extend: vi.fn(),
    review, revise: vi.fn(), record: vi.fn(), addUsage: (sum: typeof usage) => sum,
    resumedReview: legacy });
  expect(review).toHaveBeenCalledTimes(1);
});

it("publishes the reviewed original when local cleanup introduces a canon violation", async () => {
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

  const result = await f.pipeline.writeNextChapter(bookId);

  expect(f.auditor.mock.calls.map(call => call[1])).toEqual([original, rejected]);
  expect(f.settle.mock.calls[0]?.[0].content).toBe(original);
  expect(result.review.reviewedContentHash).toBe(chapterReviewContentHash(original, 1));
  expect(result.review.observations).toContainEqual(expect.objectContaining({ code: PROCEDURE_DISPLACES_SCENE }));
  expect(result.review.observations).toContainEqual(expect.objectContaining({ code: "revision-reverted" }));
  expect(result.revisionApplied).toBe(false);
  expect(await readFile(join(f.bookDir, "chapters", "0001_潮钟.md"), "utf8")).toContain(original);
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
  expect(f.writer.mock.calls[1]?.[0].candidateDraft).toMatchObject({ content: short + "\n\n" + extension });
  expect(f.extend).toHaveBeenCalledOnce();
  expect(f.auditor).toHaveBeenCalledOnce();
  expect((await loadRuntimeStateSnapshot(f.bookDir)).manifest.lastAppliedChapter).toBe(1);
  await expect(readFile(join(f.bookDir, productionPlanPath(1)), "utf8")).resolves.toContain("跳过原计划领钥匙");
});

it("reports measured prose findings on the chapter the autonomous path keeps", async () => {
  const f = await fixture();
  const content = "林青敲响了雾钟，渡船脱离浅滩。".padEnd(1800, "潮") + "\n\n一切才刚刚开始。";
  f.writer.mockImplementation(async ({ candidateDraft, onCandidate }) => {
    const draft = { title: "潮钟", content: candidateDraft?.content ?? content, tokenUsage: usage };
    await onCandidate?.(draft);
    return draft;
  });
  await f.pipeline.writeNextChapter(bookId);
  const index = await f.state.loadChapterIndex(bookId);
  expect(index[0]!.observations.some(item => item.code === "prose-lint/closing-formula")).toBe(true);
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
