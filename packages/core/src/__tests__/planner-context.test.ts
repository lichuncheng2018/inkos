import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerAgent, type OutlineSectionSelectionRequest } from "../agents/composer.js";
import { PlannerAgent } from "../agents/planner.js";
import { buildPlannerUserMessage, getPlannerMemoSystemPrompt } from "../agents/planner-prompts.js";
import { createLLMClient } from "../llm/provider.js";
import type { BookConfig } from "../models/book.js";
import type { LengthSpec } from "../models/length-governance.js";
import type { ContextPackage } from "../models/input-governance.js";
import { createInitialRuntimeState } from "../state/runtime-state-store.js";
import { buildLengthSpec } from "../utils/length-metrics.js";
import { renderWriterContext, selectWriterContext } from "../utils/writer-context.js";

const client = createLLMClient({
  service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture",
  baseUrl: "http://127.0.0.1:9/v1", apiFormat: "chat", stream: false, thinkingBudget: 0, temperature: 0,
});

const book: BookConfig = {
  id: "story", title: "Story", genre: "general", platform: "other", status: "active",
  targetChapters: 10, chapterWordCount: 1000, language: "en",
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
};

async function writeStory(bookDir: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const target = join(bookDir, "story", path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

describe("planning context", () => {
  const roots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function tempBook(): Promise<{ root: string; bookDir: string }> {
    const root = await mkdtemp(join(tmpdir(), "inkos-planner-context-"));
    roots.push(root);
    return { root, bookDir: join(root, "works/story/source") };
  }

  it("retains the named friend through role collection and writer projection", async () => {
    const { root, bookDir } = await tempBook();
    await createInitialRuntimeState({ bookDir, language: "zh" });
    await writeStory(bookDir, {
      "roles/主要角色/李自在.md": "# 李自在｜主角",
      "roles/主要角色/石大力.md": "# 石大力｜石头\n答应给朋友留饭。",
      "roles/主要角色/柳承阳.md": "# 柳承阳｜收苗使",
    });
    const goal = "李自在答应替石头挑水。";
    const selected = await new ComposerAgent({ client, model: "fixture", projectRoot: root }).selectTaskContext({
      bookDir, chapterNumber: 1, goal, language: "zh",
      contextBudget: { contextWindowTokens: 100000, reservedOutputTokens: 1000 },
    });
    const view = selectWriterContext(selected.selectedContext, {
      chapterNumber: 1, memo: { goal, body: "", threadRefs: [] },
    });
    const rendered = renderWriterContext(view, "zh");
    expect(rendered).toContain("答应给朋友留饭");
    expect(rendered).not.toContain("柳承阳");
  });

  it.each(["第222章 · 账单", "Chapter 222 · Invoice"])("selects only the assigned card %s", async heading => {
    const {root,bookDir} = await tempBook();
    await createInitialRuntimeState({bookDir,language:"en"});
    await writeStory(bookDir, {"outline/volume_map.md": "## Volume 1\n\n### Chapter 22\nOther.\n### "+heading+"\nPaid.\n### Chapter 223\nFuture."});
    const selected = await new ComposerAgent({client,model:"fixture",projectRoot:root})
      .selectTaskContext({bookDir,chapterNumber:222,goal:"Check.",language:"en"});
    expect(selected.selectedContext.filter(row=>row.source.includes("volume_map")).map(row=>row.excerpt)).toEqual(["### "+heading+"\nPaid."]);
  });

  it("sends the task goal to each selector and the memo entry exactly once", async () => {
    const { root, bookDir } = await tempBook();
    await createInitialRuntimeState({ bookDir, language: "en" });
    await writeStory(bookDir, {
      "author_intent.md": "# Author Intent\nA courier earns trust one delivery at a time.",
      "current_focus.md": "# Current Focus\nDeliver the sealed letter.",
      "outline/story_frame.md": "# Departure\nThe courier leaves.\n# Return\nThe courier returns.",
      "outline/volume_map.md": "# Volume One\nThe letter.\n# Volume Two\nThe reply.",
      "roles/major/Courier.md": "Carries the letter.",
      "roles/major/Clerk.md": "Signs for the letter.",
      "volume_summaries.md": "## Earlier\nThe letter was sealed.\n## Later\nIts sender was found.",
    });
    await writeFile(join(bookDir, "story/state/current_state.json"), JSON.stringify({
      chapter: 0,
      facts: ["courier", "clerk"].map((subject) => ({
        subject, predicate: "location", object: "station", validFromChapter: 0, validUntilChapter: null, sourceChapter: 0,
      })),
    }));
    const selectorGoals: string[] = [];
    vi.spyOn(ComposerAgent.prototype, "selectOutlineSections").mockImplementation(async (request: OutlineSectionSelectionRequest) => {
      selectorGoals.push(request.goal);
      return request.candidates.map((candidate) => candidate.source);
    });
    const memoryQueries: string[] = [];
    vi.spyOn(ComposerAgent.prototype, "selectMemoryCandidates").mockImplementation(async (request) => {
      memoryQueries.push(request.query);
      return [];
    });
    const goal = "Deliver the sealed letter before the station closes.";

    const selected = await new ComposerAgent({ client, model: "fixture", projectRoot: root }).selectTaskContext({
      bookDir, chapterNumber: 1, goal, language: "en",
      contextBudget: { contextWindowTokens: 1001, reservedOutputTokens: 1000 },
    });

    expect(selectorGoals).toEqual([goal, goal, goal, goal]);
    expect(memoryQueries).toEqual([goal]);
    expect(selected.selectedContext.find((entry) => entry.source === "runtime/chapter_memo")?.excerpt).toBe(`goal=${goal}`);
  });

  it("budgets for the main change without postponing promised results", () => {
    const prompt = getPlannerMemoSystemPrompt("zh", true);
    expect(prompt).toContain("哪件事最值得读者等");
    expect(prompt).toContain("先合并例行过程");
    expect(prompt).toContain("只把未指定当章兑现的次要事件留到后面");
  });

  it("keeps chapter length constraints without assigning scene counts or per-scene quotas", () => {
    for (const language of ["zh", "en"] as const) {
      const prompt = getPlannerMemoSystemPrompt(language);
      expect(prompt).toMatch(/fixed scene count|不规定全章场次数/);
      expect(prompt).toMatch(/per-scene word figures|场次标题上分配字数/);
      expect(prompt).toMatch(/chapter target and any hard range|用户目标和硬性上下限/);
      expect(prompt).not.toMatch(/Two to four scenes|全章两到四场|各场加起来等于/);
      expect(prompt).not.toMatch(/scene headings add up to the target|各场标题里的字数加起来等于/);
    }
    const firstChapter = buildPlannerUserMessage({
      chapterNumber: 1,
      contextPackage: { chapter: 1, selectedContext: [] },
      lengthBudget: { target: 1000, unit: "words" },
      language: "en",
    });
    expect(firstChapter).toContain("Keep required causes; do not skip ahead");
    expect(firstChapter).toContain("chapter results actually happening on the page");
    const englishChapterPrompt = buildPlannerUserMessage({
      chapterNumber: 2,
      contextPackage: { chapter: 2, selectedContext: [] },
      lengthBudget: { target: 1000, unit: "words" },
      language: "en",
    });
    expect(englishChapterPrompt).toContain("only when the result and the assigned events causally call for it");
    expect(englishChapterPrompt).not.toContain("immediately used");
    expect(englishChapterPrompt).not.toContain("last beat names the next concrete thing");
    const chineseChapterPrompt = buildPlannerUserMessage({
      chapterNumber: 2,
      contextPackage: { chapter: 2, selectedContext: [] },
      lengthBudget: { target: 1000, unit: "字" },
      language: "zh",
    });
    expect(chineseChapterPrompt).toContain("只有卷纲安排或结果因果带出使用、反应或下一步时才写");
    expect(chineseChapterPrompt).not.toContain("立刻办成一件事");
    expect(chineseChapterPrompt).not.toContain("最后一拍只留下下一件");
  });

  async function planWith(
    files: Record<string, string>,
    externalContext?: string,
    bookInput: BookConfig = book,
    lengthSpec?: LengthSpec,
  ): Promise<{
    readonly goal: string;
    readonly memoContext: ContextPackage;
    readonly target: number;
  }> {
    const { root, bookDir } = await tempBook();
    await writeStory(bookDir, files);
    let goal = "";
    vi.spyOn(ComposerAgent.prototype, "selectTaskContext").mockImplementation(async (input) => {
      goal = input.goal;
      return {
        chapter: input.chapterNumber,
        selectedContext: [
          { source: "runtime/chapter_memo", reason: "Carry the planner's chapter memo into governed writing.", excerpt: `goal=${input.goal}`, protection: "protected" },
          { source: "story/current_focus.md", reason: "Current task focus for this chapter.", excerpt: files["current_focus.md"]!, protection: "protected" },
          { source: "story/author_intent.md", reason: "Long-term intent.", excerpt: files["author_intent.md"]!, protection: "protected" },
          { source: "story/outline/volume_map.md#volume-one", reason: "Anchor the default planning node.", excerpt: "# Volume One", protection: "protected" },
        ],
      };
    });
    let memoContext: ContextPackage | undefined;
    let target = 0;
    vi.spyOn(PlannerAgent.prototype, "planChapterMemo").mockImplementation(async (input) => {
      memoContext = input.contextPackage;
      target = input.lengthSpec.target;
      return { chapter: input.chapterNumber, goal: "Deliver the letter.", body: "The courier delivers the letter.", threadRefs: [] };
    });

    await new PlannerAgent({ client, model: "fixture", projectRoot: root }).planChapter({
      book: bookInput, bookDir, chapterNumber: 1, externalContext, lengthSpec,
    });
    return { goal, memoContext: memoContext!, target };
  }

  it.each([
    { spec: undefined, expected: 700 },
    { spec: buildLengthSpec(600, "en", { maxChapterLength: 700 }), expected: 600 },
  ])("plans for $expected words under book and chapter constraints", async ({ spec, expected }) => {
    const { target } = await planWith({
      "author_intent.md": "A courier earns trust one delivery at a time.",
      "current_focus.md": "Deliver the sealed letter.",
    }, undefined, { ...book, maxChapterLength: 700 }, spec);
    expect(target).toBe(expected);
  });

  it("does not repeat a brief that author intent already copies", async () => {
    const brief = "# Brief\nA courier earns trust one delivery at a time.";
    const { goal, memoContext } = await planWith({
      "author_intent.md": brief,
      "current_focus.md": "# Current Focus\nDeliver the sealed letter.",
      "brief.md": brief,
    }, "Keep the station scene short.");

    expect(goal.split("A courier earns trust").length - 1).toBe(1);
    expect(goal).toContain("Keep the station scene short.");
    expect(memoContext.selectedContext.map((entry) => entry.source)).toEqual([
      "story/current_focus.md",
      "story/author_intent.md",
      "story/outline/volume_map.md#volume-one",
    ]);
  });

  it("keeps a distinct brief once, after author intent and below it in precedence", async () => {
    const { goal, memoContext } = await planWith({
      "author_intent.md": "# Author Intent\nThe courier works for the guild.",
      "current_focus.md": "# Current Focus\nDeliver the sealed letter.",
      "brief.md": "# Brief\nThe courier works alone.",
    });

    expect(goal.split("The courier works alone.").length - 1).toBe(1);
    expect(memoContext.selectedContext.map((entry) => entry.source)).toEqual([
      "story/current_focus.md",
      "story/author_intent.md",
      "story/brief.md",
      "story/outline/volume_map.md#volume-one",
    ]);
    const briefEntry = memoContext.selectedContext.find((entry) => entry.source === "story/brief.md")!;
    expect(briefEntry.excerpt).toBe("# Brief\nThe courier works alone.");
    expect(briefEntry.reason).toContain("take precedence");
  });
});
