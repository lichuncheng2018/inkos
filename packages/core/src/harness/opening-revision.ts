import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BookRulesSchema } from "../models/book-rules.js";
import { ChapterMetaSchema } from "../models/chapter.js";
import { ChapterSummaryRowSchema, HookRecordSchema, StateFactInputSchema } from "../models/runtime-state.js";
import { StateManager } from "../state/manager.js";
import { archiveChapterVersion } from "../state/chapter-workspace.js";
import { buildRuntimeStateArtifactsFromSnapshot, loadRuntimeStateSnapshotAtChapter, runtimeProjectionWrites } from "../state/runtime-state-store.js";
import { renderHooksProjection } from "../state/state-projections.js";
import { checkStandingRules } from "../agents/foundation-plan.js";
import { renderChapterDocument } from "../utils/chapter-document.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { assertChapterLength, buildLengthSpec, countChapterLength } from "../utils/length-metrics.js";
import { readerCheckpoint } from "../pipeline/serial-reader.js";
import { productionStateHash, type ProductionPlan } from "../pipeline/production-plan.js";
import { loadWorkManifest } from "./work-store.js";
import { syncWorkSourceArtifacts } from "./source-sync.js";

const text = z.string().trim().min(1);
const opening = z.object({
  expectedUpdatedAt: z.string().datetime(),
  premise: text, authorIntent: text, storyFrame: text, volumeMap: text, focus: text,
  bookRules: text, bookRulesData: BookRulesSchema,
  roles: z.array(z.object({ name: text.regex(/^(?:主要角色|次要角色|major|minor)\/[\p{L}\p{N} _·-]+\.md$/u), body: text }).strict()),
  content: text, goal: text, summary: ChapterSummaryRowSchema, facts: z.array(StateFactInputSchema).min(1),
  initialHooks: z.array(HookRecordSchema), advancedHooks: z.array(HookRecordSchema),
  completed: z.array(z.object({ event: text, quote: text }).strict()).min(1).max(12),
  nextChapter: text, remainingStage: text,
}).strict();

function conflict(message: string): never {
  throw Object.assign(new Error(message), { code: "ARTIFACT_REVISION_CONFLICT" });
}

/** Replace a single-chapter opening and its authored foundations together. Never
 * overwrite a later chapter, inherit old approval, or project a new draft on top
 * of the facts its predecessor introduced. */
export async function importOpeningRevision(projectRoot: string, workId: string, payload: unknown) {
  const input = opening.parse(payload);
  checkStandingRules(input);
  const state = new StateManager(projectRoot);
  const release = await state.acquireBookLock(workId);
  try {
    const work = await loadWorkManifest(projectRoot, workId);
    if (work.profileId !== "longform-novel" || work.status === "archived" || work.updatedAt !== input.expectedUpdatedAt)
      conflict("Refresh the active novel before replacing its opening.");
    const book = await state.loadBookConfig(workId);
    const dir = state.bookDir(workId);
    const index = await state.loadChapterIndex(workId);
    const chapters = (await readdir(join(dir, "chapters"))).filter(file => /^\d+_.*\.md$/u.test(file));
    if (index.length !== 1 || index[0]?.number !== 1 || chapters.length !== 1 || !chapters[0]!.startsWith("0001_"))
      conflict("Only a novel with exactly one chapter can replace its opening this way.");
    const original = index[0]!;
    const { language } = book;
    const { summary, content, initialHooks, advancedHooks } = input;
    if (summary.chapter !== 1 || summary.title !== original.title || !summary.events.trim() || /^#\s/mu.test(content)
      || new Set(advancedHooks.map(h => h.hookId)).size !== advancedHooks.length
      || advancedHooks.some(h => !initialHooks.some(initial => initial.hookId === h.hookId))
      || initialHooks.some(h => h.startChapter !== 0 || h.lastAdvancedChapter !== 0)
      || advancedHooks.some(h => h.startChapter > 1 || h.lastAdvancedChapter !== 1)
      || input.completed.some(e => !content.includes(e.quote) || e.quote.replace(/\s/gu, "").length > 600))
      throw Object.assign(new Error("Check chapter title, hook chronology and exact event quotes."), { code: "FOUNDATION_OPENING_INVALID" });
    const lengthSpec = buildLengthSpec(book.chapterWordCount, language, book);
    assertChapterLength(content, lengthSpec);
    const wordCount = countChapterLength(content, lengthSpec.countingMode);
    const now = new Date().toISOString();
    const chapter = ChapterMetaSchema.parse({ number: 1, title: original.title, wordCount, lengthSpec,
      createdAt: original.createdAt, updatedAt: now, observations: [], provenance: "edited" });
    const baseline = await loadRuntimeStateSnapshotAtChapter({ bookDir: dir, chapterNumber: 0, language });
    if (baseline.manifest.lastAppliedChapter !== 0 || baseline.chapterSummaries.rows.length ||
        JSON.stringify(initialHooks.map(h => h.hookId).sort()) !== JSON.stringify(baseline.hooks.hooks.map(h => h.hookId).sort()))
      conflict("Initial hook inventory changed.");
    const hooks = { hooks: initialHooks };
    const projection = buildRuntimeStateArtifactsFromSnapshot({
      snapshot: { ...baseline, hooks }, language,
      delta: { chapter: 1, chapterSummary: summary, factOps: { upsert: input.facts, expire: [] },
        hookOps: { upsert: advancedHooks, resolve: [], mention: [], defer: [] }, newHookCandidates: [] },
    });
    const plan: ProductionPlan = {
      completed: input.completed, contentHash: chapterReviewContentHash(content, 1),
      stateHash: productionStateHash(projection.snapshot), nextChapter: input.nextChapter, remainingStage: input.remainingStage,
    };
    const json = (v: unknown) => JSON.stringify(v, null, 2);
    const files = new Map<string, string>([
      ["brief.md", input.premise], ["story/brief.md", input.authorIntent], ["story/author_intent.md", input.authorIntent],
      ["story/outline/story_frame.md", input.storyFrame], ["story/outline/volume_map.md", input.volumeMap],
      ["story/current_focus.md", input.focus], ["story/book_rules.md", input.bookRules],
      ["story/book_rules.json", json(input.bookRulesData)], ["book.json", json({ ...book, updatedAt: now })],
      ["chapters/" + chapters[0], renderChapterDocument(1, original.title, content, language)],
      ["chapters/index.json", json([chapter])], ["story/snapshots/0/state/hooks.json", json(hooks)],
      ["story/snapshots/0/pending_hooks.md", renderHooksProjection(hooks, language)],
      ["story/snapshots/1/production_plan.json", json(plan)],
      ["story/runtime/chapter-0001.reader.json", json(readerCheckpoint({ lineage: "", items: [] }, 1, original.title, content, language))],
    ]);
    for (const role of input.roles) files.set("story/roles/" + role.name, role.body);
    for (const base of ["story", "story/snapshots/1"]) {
      for (const file of runtimeProjectionWrites(base, projection))
        files.set(file.relativePath.replaceAll("\\", "/"), String(file.content));
    }
    const current = new Map(work.artifacts.flatMap(a => a.revisions
      .filter(r => r.id === a.currentRevisionId).map(r => [r.path, r] as const)));
    const writes = [];
    for (const [path, body] of files) {
      const revision = current.get("source/" + path);
      if (!revision || revision.checksum !== "sha256:" + createHash("sha256").update(await readFile(join(dir, path))).digest("hex"))
        conflict("Source changed or not registered: " + path);
      writes.push({ relativePath: join("works", workId, "source", path), content: body.trimEnd() + "\n" });
    }
    // Update the visible memo and its typed cache together. Historical model
    // traces remain untouched. No automatic review status is copied forward.
    const intent = { chapter: 1, goal: input.goal };
    const body = language === "zh" ? "## 场次\n" + summary.events + "\n\n## 备注\n- " + summary.stateChanges
      : "## Scenes\n" + summary.events + "\n\n## Notes\n- " + summary.stateChanges;
    const memo = { ...intent, body, threadRefs: advancedHooks.map(h => h.hookId) };
    const runtime = join("works", workId, "source", "story", "runtime");
    writes.push({relativePath: join(runtime, "chapter-0001.intent.md"), content: "# " + intent.goal + "\n\n" + body + "\n"});
    writes.push({relativePath: join(runtime, "chapter-0001.plan.json"),
      content: json({version: 2, intent, memo, plannerInputs: ["story/author_intent.md", "story/outline/volume_map.md"]}) + "\n"});
    await archiveChapterVersion(dir, 1, await readFile(join(dir, "chapters", chapters[0]!), "utf8"), "manual");
    const saved = await syncWorkSourceArtifacts({ projectRoot, workId, accept: true, writes });
    return { chapter: 1, wordCount, updatedAt: saved.updatedAt };
  } finally {
    await release();
  }
}
