import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasSkillAudiences, skillBodyForAudience } from "../skills/audience.js";
import { hydrateActivatedSkillGuidance } from "../agent/skill-tool.js";
import { loadAvailableAgentSkills } from "../skills/builtin-loader.js";

const scoped = [
  "# Craft",
  "",
  "Shared principle.",
  "",
  "<!-- audience: planner -->",
  "## Planning",
  "Plan scenes. Load `references/planning.md`.",
  "",
  "<!-- audience: writer, reviser -->",
  "## Prose",
  "Write scenes.",
  "",
  "<!-- audience: reviewer -->",
  "## Review",
  "List machine traces. Load `references/planning.md` and `references/review.md`.",
  "",
  "<!-- audience: all -->",
  "## Closing",
  "Applies to everyone.",
].join("\n");

describe("skill audience sections", () => {
  it("gives each worker the shared text and its own sections", () => {
    expect(hasSkillAudiences(scoped)).toBe(true);
    expect(skillBodyForAudience(scoped, "writer")).toBe(
      "# Craft\n\nShared principle.\n\n## Prose\nWrite scenes.\n\n## Closing\nApplies to everyone.",
    );
    const planner = skillBodyForAudience(scoped, "planner");
    expect(planner).toContain("## Planning");
    expect(planner).not.toContain("## Prose");
    expect(planner).not.toContain("machine traces");
    // A selector reads no scoped section, only what every worker shares.
    expect(skillBodyForAudience(scoped, "selector")).toBe("# Craft\n\nShared principle.\n\n## Closing\nApplies to everyone.");
  });

  it("keeps the whole method for a reader without an audience and never leaks marker lines", () => {
    const whole = skillBodyForAudience(scoped, undefined);
    expect(whole).toContain("## Planning");
    expect(whole).toContain("## Review");
    expect(whole).not.toContain("audience:");
    expect(skillBodyForAudience(scoped.replace(/\n/g, "\r\n"), "writer")).not.toContain("## Planning");
  });

  it("leaves a Skill without markers untouched", () => {
    const plain = "# Craft\n\n\n\nAll of it.";
    expect(hasSkillAudiences(plain)).toBe(false);
    expect(skillBodyForAudience(plain, "writer")).toBe(plain);
  });
});

describe("audience-scoped skill hydration", () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), "inkos-skill-audience-"));
    await mkdir(join(baseDir, "references"), { recursive: true });
    await writeFile(join(baseDir, "references", "planning.md"), "# Planning reference\nScenes carry the chapter goal.", "utf-8");
    await writeFile(join(baseDir, "references", "review.md"), "# Review reference\nMachine traces in prose scenes.", "utf-8");
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  const activation = (body: string) => [{
    skill: { id: "craft", name: "Craft", description: "Craft method.", body, source: "external" as const, baseDir },
    resources: [{ path: "references/review.md", body: "stale copy", charStart: 0, charEnd: 10 }],
  }];
  const paths = (hydrated: Awaited<ReturnType<typeof hydrateActivatedSkillGuidance>>) => hydrated![0]!.resources.map((resource) => resource.path);

  it("loads only the references a worker's own sections name", async () => {
    const query = "Write the scenes of this chapter and review machine traces";
    const writer = await hydrateActivatedSkillGuidance(activation(scoped), query, "writer");
    expect(writer![0]!.skill.body).not.toContain("## Review");
    // Neither the reference attached for another worker nor a task-text match comes back.
    expect(paths(writer)).toEqual([]);

    const planner = await hydrateActivatedSkillGuidance(activation(scoped), query, "planner");
    expect(paths(planner)).toEqual(["references/planning.md"]);

    const reviewer = await hydrateActivatedSkillGuidance(activation(scoped), query, "reviewer");
    expect(paths(reviewer)).toEqual(["references/planning.md", "references/review.md"]);
    expect(reviewer![0]!.resources[1]!.body).toContain("Machine traces");
  });

  it("keeps full-body behaviour for unmapped workers and unmarked Skills", async () => {
    const unmapped = await hydrateActivatedSkillGuidance(activation(scoped), "review machine traces", undefined);
    expect(unmapped![0]!.skill.body).toContain("## Planning");
    expect(unmapped![0]!.skill.body).not.toContain("audience:");
    expect(new Set(paths(unmapped))).toEqual(new Set(["references/planning.md", "references/review.md"]));

    const plain = "Plan scenes with `references/planning.md`.";
    const unmarked = await hydrateActivatedSkillGuidance(activation(plain), "review machine traces", "writer");
    expect(unmarked![0]!.skill.body).toBe(plain);
    expect(paths(unmarked)).toContain("references/planning.md");
  });
});

describe("built-in long-form skills by audience", () => {
  it("hands the prose writer the prose craft without planning, review or settlement material", async () => {
    const { skills } = await loadAvailableAgentSkills({ projectRoot: "" });
    const craft = skills.find((skill) => skill.id === "inkos-long-writing")!;
    const voice = skills.find((skill) => skill.id === "inkos-author-style")!;
    const [writer] = (await hydrateActivatedSkillGuidance([{ skill: craft, resources: [] }], "写下一章", "writer"))!;
    expect(writer!.skill.body).toContain("### 中文正文");
    expect(writer!.skill.body).not.toContain("## Chapter planning");
    expect(writer!.skill.body).not.toContain("## State settlement");
    expect(writer!.skill.body).not.toContain("中文正文里常见的机器痕迹");
    expect(writer!.skill.body).not.toContain("章纲备注里的台账只用来核对");
    expect(writer!.resources).toEqual([]);

    const [settler] = (await hydrateActivatedSkillGuidance([{ skill: craft, resources: [] }], "写下一章", "settler"))!;
    expect(settler!.skill.body).toContain("## State settlement");
    expect(settler!.skill.body).not.toContain("### 中文正文");
    expect(settler!.resources.map((resource) => resource.path)).toEqual(["references/state-projection.md"]);

    for (const audience of ["architect", "planner"]) {
      const plan = skillBodyForAudience(craft.body, audience);
      expect(plan).toContain("普通物件和动作");
      expect(plan).toContain("还剩多久");
      expect(plan).toContain("不替人物编排苦处");
    }
    const writerVoice = skillBodyForAudience(voice.body, "writer");
    expect(writerVoice).toContain("## 作者原文");
    expect(writerVoice).toContain("### 我的个人文风要求");
    expect(writerVoice).toContain("我没有什么小说写作经验");
    expect(writerVoice).toContain("旁人先顾自己那摊事");
    expect(writerVoice).not.toContain("谁看见了主角的变化，就给谁一个反应");
    expect(writerVoice).not.toContain("## 审稿与修订");
    // Settlement records facts plainly; the author voice has nothing to tell it.
    expect(skillBodyForAudience(voice.body, "settler")).not.toContain("## 作者原文");
    const reviewerVoice = skillBodyForAudience(voice.body, "reviewer");
    expect(reviewerVoice).toContain("## 审稿与修订");
    expect(reviewerVoice).toContain("真正需要处理的是");
    expect(reviewerVoice).toContain("先按整场阅读效果判断");
    for (const audience of ["writer", "reviser", "reviewer"]) {
      const body = skillBodyForAudience(voice.body, audience);
      // The author's own words and all four examples go only to the prose and review roles.
      expect(body).toContain("张椿承又看了一眼面板，突破了？这才过去多久？？");
      expect(body).toContain("这一觉睡到了天亮，青木诀一直在运转，以后不用刻意修炼了。");
      expect(body).toContain("八块就八块，不过能保命，这花得值。");
      expect(body).toContain("敛息术已经选了两次，不知道到第三次是什么效果。");
      expect(body).toContain("剧情负责爽，人物负责代入，文字负责把事情讲清楚。");
      expect(body).toContain("段中用逗号，段末才用句号");
      expect(body).not.toContain("可以在同一段里用句号分开");
      if (audience !== "writer") expect(body).toContain("只为衬托身世可怜");
      expect(body).toContain("“我不去，你们自己去吧。”");
      expect(body).not.toMatch(/对白里的句号就去掉|“”里不放句号|段中句号改成逗号/u);
      expect(body).toContain("这不是一套面板或数字规范");
    }
    const plannerVoice = skillBodyForAudience(voice.body, "planner");
    expect(plannerVoice).toContain("普通事情简要交代，关键变化和它带来的收益要充分兑现");
    expect(plannerVoice).toContain("章尾留盼头");
    expect(plannerVoice).toContain("有人在场的事排成戏");
    expect(plannerVoice).toContain("取决于眼力和线索");
    expect(plannerVoice).not.toContain("普通正文每段最多80字");
    expect(plannerVoice).not.toContain("半角直双引号");
    expect(plannerVoice).not.toContain("## 作者原文");
    expect(plannerVoice).not.toContain("张椿承又看了一眼面板");
  });

  it("keeps the author's original wording and examples out of planning and settlement", async () => {
    const { skills } = await loadAvailableAgentSkills({ projectRoot: "" });
    const voice = skills.find((skill) => skill.id === "inkos-author-style")!;

    for (const audience of ["planner", "settler"] as const) {
      const body = skillBodyForAudience(voice.body, audience);
      expect(body).not.toContain("### 我的个人文风要求");
      expect(body).not.toContain("八块就八块，不过能保命，这花得值。");
      expect(body).not.toContain("## 审稿与修订");
    }
    // Only the reviewer and reviser read the review-only section.
    expect(skillBodyForAudience(voice.body, "reviser")).toContain("## 审稿与修订");
    expect(skillBodyForAudience(voice.body, "writer")).not.toContain("## 审稿与修订");
    expect(skillBodyForAudience(voice.body, "planner")).not.toContain("## 审稿与修订");
  });

  it("leaves the check for a chapter told at one even temperature to the reviewer", async () => {
    const { skills } = await loadAvailableAgentSkills({ projectRoot: "" });
    const craft = skills.find((skill) => skill.id === "inkos-long-writing")!;

    expect(skillBodyForAudience(craft.body, "reviewer")).toContain("- Movement:");
    expect(skillBodyForAudience(craft.body, "writer")).not.toContain("- Movement:");
    expect(skillBodyForAudience(craft.body, "planner")).not.toContain("- Movement:");
  });
});
