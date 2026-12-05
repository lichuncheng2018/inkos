import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as workers from "../agent/worker-agent.js";
import { createDraftChapterOpeningTool } from "../harness/tools/longform-production.js";
import { createWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { createLLMClient } from "../llm/provider.js";
import { PipelineRunner } from "../pipeline/runner.js";
import { StateManager } from "../state/manager.js";
import { chapterOpeningHash } from "../utils/chapter-opening.js";

const roots: string[] = [];
const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const cases = [
  {
    language: "zh", genre: "都市悬疑", result: "pass", assessment: "strong",
    canon: "首500字保持停电时间为零点。林雁亲眼看见相邻楼的表停在十一点五十九。",
    scene: "林雁用手表复核隔壁楼的挂钟，从此知道停电之前有人进过屋。",
    excerpt: "林雁抬起手腕。零点。隔壁那只据说是停电才停下的钟，指着十一点五十九。",
    reason: "想知道谁先动了那只钟，以及为什么要让人误以为是停电。",
  },
  {
    language: "en", genre: "family drama", result: "pass", assessment: "strong",
    canon: "Ada sets one cup on the table. Her sister chooses to use the cracked one from the shelf.",
    scene: "Start at the table. Her sister leaves the offered cup alone and takes their father's cracked cup. Ada recognizes it and moves over.",
    excerpt: "Ada put out a cup. Her sister reached past it for the cracked one Dad never let them touch. Ada pushed her chair over to make room.",
    reason: "The choice of their father's cup changes who is welcome at the table. I want to see what the sisters can now say to each other.",
  },
  {
    language: "zh", genre: "传统修仙", result: "revise", assessment: "adequate",
    canon: "前500字内守门人要用一盏灯换回借出的钥匙。",
    scene: "守门人交灯换钥匙，门恢复原样。",
    excerpt: "守门人把灯给了过路人，取回钥匙。石门照常开了。明日他还能再借一次。",
    reason: "清楚交代换回钥匙的经过。下一次借用已说清，没有让我想继续看的变化。",
  },
] as const;

it.each(cases)("runs the formal opening tool with scoped inputs for $genre ($language)", async story => {
  const root = await mkdtemp(join(tmpdir(), "inkos-opening-flow-"));
  roots.push(root);
  const state = new StateManager(root);
  const bookId = "opening-fixture";
  const title = "Opening fixture";
  const now = new Date().toISOString();
  await saveWorkManifest(root, createWorkManifest({ id: bookId, title, language: story.language, profileId: "longform-novel" }));
  await state.saveBookConfig(bookId, { id: bookId, title, language: story.language, genre: story.genre,
    platform: "fixture", status: "outlining", chapterWordCount: 2000, targetChapters: 30,
    autonomousLongform: story.language === "zh", createdAt: now, updatedAt: now });
  const bookDir = state.bookDir(bookId);
  const later = "UNRELATED_FUTURE_SCENE";
  const modelsOnly = "COORDINATOR_REVIEW_PROCEDURE";
  const creationOnly = story.language === "zh"
    ? "本次不生成黄金500字或小说正文"
    : "Do not generate the opening or chapter prose during this setup.";
  const canonRule = "The protagonist must keep the family name hidden.";
  const authorApproval = "The author must approve the opening before the chapter can continue.";
  const viewpoint = "Close third person";
  const protagonist = { name: "Opening protagonist", personalityLock: ["Observant"], behavioralConstraints: ["Act on evidence"] };
  const files = {
    "author_intent.md": `${story.canon}\n\n${creationOnly}\n\n${later}`,
    "brief.md": `${story.canon}\n\n${creationOnly}\n\n${later}`,
    "book_rules.md": `${story.canon}\n\n${creationOnly}\n\n${authorApproval}`,
    "outline/story_frame.md": `Serial premise\n\n${creationOnly}`,
    "outline/volume_map.md": later,
    "book_rules.json": JSON.stringify({ version: "2", narrativePerson: viewpoint, protagonist,
      prohibitions: [`${canonRule} ${creationOnly}`, authorApproval], enableFullCastTracking: false, allowedDeviations: [] }),
  };
  await mkdir(join(bookDir, "story", "outline"), { recursive: true });
  await Promise.all(Object.entries(files).map(([path, content]) => writeFile(join(bookDir, "story", path), content, "utf8")));
  await state.saveChapterIndex(bookId, []);
  const client = createLLMClient({ service: "custom", provider: "openai", configSource: "studio", model: "fixture", apiKey: "fixture",
    baseUrl: "http://127.0.0.1:1/v1", apiFormat: "chat", stream: false, thinkingBudget: 0 });
  const pipeline = new PipelineRunner({ projectRoot: root, client, model: "fixture" });
  const callOrder: string[] = [];
  vi.spyOn(workers, "runWorkerAgentTool").mockImplementation(async (_client, _model, messages, tool) => {
    callOrder.push(tool.name);
    if (tool.name === "submit_opening_design") {
      const input = JSON.parse(messages.find(message => message.role === "user")!.content);
      expect(input).toMatchObject({ instruction: modelsOnly, authorIntent: expect.stringContaining(story.canon), brief: "",
        bookRules: expect.stringContaining(authorApproval), bookProhibitions: expect.stringContaining(canonRule) });
      expect(JSON.stringify(input)).not.toContain(creationOnly);
      return tool.validate?.({ decision: "DISCARDED_STAGING_COMPARISON", scene: story.scene, voice: "Close to the viewpoint character", constraints: [story.canon, canonRule] }) as never;
    }
    expect(tool.name).toBe("submit_opening_review");
    const inputs = messages.filter(message => message.role === "user").map(message => message.content);
    expect(inputs[0]).toBe(story.excerpt);
    expect(inputs[1]).toContain("1\t");
    expect(messages[0]?.content).not.toContain(story.canon);
    const evidence = { startLine: 1, endLine: 1 };
    const reading = { assessment: story.assessment, evidence, reason: story.reason };
    const checks = Object.fromEntries(["naturalness", "immersion", "voice", "premise", "payoff", "momentum", "prose"]
      .map(key => [key, { ...reading, assessment: "strong" }]));
    return tool.validate?.({ reading, summary: story.reason, checks, facts: { rules: [], realized: [evidence], pending: [] } }) as never;
  });
  const writer = vi.spyOn(workers, "runWorkerAgent").mockImplementation(async (_client, _model, messages) => {
    callOrder.push("writer");
    const input = messages.map(message => message.content).join("\n");
    expect(input).toContain(story.scene);
    expect(input).toContain(story.canon);
    expect(input).toContain(canonRule);
    expect(input).toContain(viewpoint);
    expect(input).toContain(protagonist.name);
    expect(input).not.toContain(creationOnly);
    expect(input).not.toContain(authorApproval);
    expect(input).not.toContain(later);
    expect(input).not.toContain(modelsOnly);
    expect(input).not.toContain("DISCARDED_STAGING_COMPARISON");
    return { content: story.excerpt, usage };
  });

  const result = await createDraftChapterOpeningTool(pipeline, bookId).execute("opening", { instruction: modelsOnly });

  expect(result.details).toMatchObject({ status: story.result, content: story.excerpt, attempts: 1,
    openingReview: { reading: { reason: story.reason }, contentHash: chapterOpeningHash(story.excerpt, story.language) } });
  expect(callOrder).toEqual(["submit_opening_design", "writer", "submit_opening_review"]);
  expect(writer).toHaveBeenCalledTimes(1);
  expect(await state.loadChapterIndex(bookId)).toEqual([]);
  expect(await readdir(join(bookDir, "chapters"))).toEqual(["index.json"]);
  expect(await readdir(join(bookDir, "story"))).not.toContain("runtime");
  expect(await readFile(join(bookDir, "story", "author_intent.md"), "utf8")).toBe(files["author_intent.md"]);
  expect(await readFile(join(bookDir, "story", "book_rules.json"), "utf8")).toBe(files["book_rules.json"]);
});
