import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appendActivatedSkillGuidance, prepareWorkerMessages } from "../agents/base.js";
import { getPlannerMemoSystemPrompt } from "../agents/planner-prompts.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";
import { withExecutionEvidence } from "../harness/execution-evidence.js";
import { createLLMClient } from "../llm/provider.js";
import { createSkillRegistry, loadAvailableAgentSkills } from "../skills/index.js";
import {
  applyRequiredProfileSkills,
  applyRequiredWorkSkills,
  resolveProfileSkillActivations,
} from "../skills/activations.js";
import { WorkProfileSchema } from "../harness/contracts.js";
import { createWorkManifest } from "../harness/work-store.js";

const externalSkill = {
  id: "writer-distillation",
  name: "Writer Distillation",
  description: "Distill transferable writing craft.",
  body: "Separate craft from surface wording.",
  source: "external",
} as const;

describe("AgentSkills registry", () => {
  it("does not inject implicit InkOS built-in skills", () => {
    const registry = createSkillRegistry();

    expect(registry.listSkills()).toEqual([]);
  });

  it("resolves user-forced skills", () => {
    const registry = createSkillRegistry({ skills: [externalSkill] });

    const result = registry.resolveSkills({
      requestedSkills: ["writer-distillation"],
    });

    expect(result.usedSkills.map((skill) => skill.id)).toEqual(["writer-distillation"]);
    expect(result.forcedSkillIds).toEqual(["writer-distillation"]);
    expect(result.missingSkillIds).toEqual([]);
  });

  it("reports unknown forced skills instead of silently dropping them", () => {
    const registry = createSkillRegistry({ skills: [externalSkill] });

    const result = registry.resolveSkills({
      requestedSkills: ["not-a-skill", "writer-distillation"],
    });

    expect(result.usedSkills.map((skill) => skill.id)).toEqual(["writer-distillation"]);
    expect(result.missingSkillIds).toEqual(["not-a-skill"]);
  });

  it("excludes disabled skills from forced selection", () => {
    const registry = createSkillRegistry({ skills: [externalSkill] });

    const result = registry.resolveSkills({
      disabledSkills: ["writer-distillation"],
      requestedSkills: ["writer-distillation"],
    });

    expect(result.usedSkills).toEqual([]);
    expect(result.disabledSkillIds).toEqual(["writer-distillation"]);
  });

  it("does not auto-load skills without an explicit request", () => {
    const registry = createSkillRegistry();

    expect(registry.resolveSkills({}).usedSkills.map((skill) => skill.id)).toEqual([]);
  });

  it("applies required profile Skills to the main turn alongside user-forced Skills", () => {
    const scriptSkill = {
      id: "inkos-script-writing",
      name: "Script Writing",
      description: "Script craft.",
      body: "Write performable scenes.",
      source: "builtin" as const,
    };
    const registry = createSkillRegistry({ skills: [scriptSkill, externalSkill] });
    const profile = createBuiltInWorkProfileRegistry().require("script");
    const effective = applyRequiredProfileSkills(
      registry.resolveSkills({ requestedSkills: ["writer-distillation"] }),
      profile,
    );

    expect(effective.usedSkills.map((skill) => skill.id)).toEqual([
      "inkos-script-writing",
      "writer-distillation",
    ]);
    expect(effective.forcedSkillIds).toEqual([
      "inkos-script-writing",
      "writer-distillation",
    ]);
    expect(createBuiltInWorkProfileRegistry().require("visual-asset").requiredSkillIds)
      .toEqual(["inkos-story-cover"]);
  });

  it("keeps a derived Work's professional Skill active after its creation turn", () => {
    const skills = [
      {
        id: "inkos-long-writing",
        name: "Long Writing",
        description: "Long-form craft.",
        body: "Preserve long-form continuity.",
        source: "builtin" as const,
      },
      {
        id: "inkos-fanfic-writing",
        name: "Fanfic Writing",
        description: "Fan-fiction craft.",
        body: "Preserve source canon and the allowed divergence.",
        source: "builtin" as const,
      },
    ];
    const registry = createSkillRegistry({ skills });
    const work = createWorkManifest({
      id: "fanfic-work",
      title: "Fanfic Work",
      profileId: "longform-novel",
      language: "en",
      metadata: { creationKind: "fanfic" },
    });
    const effective = applyRequiredWorkSkills(
      applyRequiredProfileSkills(
        registry.resolveSkills({}),
        createBuiltInWorkProfileRegistry().require("longform-novel"),
      ),
      work,
    );

    expect(effective.usedSkills.map((skill) => skill.id)).toEqual([
      "inkos-long-writing",
      "inkos-fanfic-writing",
    ]);
    expect(effective.forcedSkillIds).toEqual([
      "inkos-long-writing",
      "inkos-fanfic-writing",
    ]);
  });

  it("uses distinct default voices for Chinese xuanhuan and other Chinese prose", async () => {
    const root = await mkdtemp(join(tmpdir(), "inkos-genre-voice-"));
    try {
      const client = createLLMClient({ service: "custom", configSource: "studio", provider: "openai", model: "test-model", baseUrl: "https://example.invalid/v1", apiKey: "fixture", apiFormat: "chat", stream: true, temperature: 0, thinkingBudget: 0 });
      const workerPrompt = async (metadata: Record<string, unknown>, language = "zh", profileId = "longform-novel", worker = "writer") => {
        const work = createWorkManifest({ id: "voice-work", title: "Voice Work", profileId, language, metadata });
        const applied: string[] = [];
        const messages = await withExecutionEvidence(
          (type, payload) => {
            if (type === "skills-applied") applied.push(...(payload.skills as Array<{ id: string }>).map((skill) => skill.id));
          },
          () => prepareWorkerMessages({ client, projectRoot: root }, [
            ...(worker === "planner" ? [{ role: "system" as const, content: getPlannerMemoSystemPrompt(language === "en" ? "en" : "zh") }] : []),
            { role: "user", content: "处理本章。" },
          ], 128, worker),
          createBuiltInWorkProfileRegistry().require(profileId),
          work,
        );
        return { applied, text: messages.map((message) => message.content).join("\n") };
      };

      const xianxia = await workerPrompt({ genre: "传统玄幻修仙/系统爽文" });
      expect(xianxia.applied).toEqual(["inkos-long-writing", "inkos-ziling-style"]);
      expect(xianxia.text).toContain("看到关键选择和结果");
      expect(xianxia.text).toContain("# 紫灵风雪流修仙文风");
      expect(xianxia.text).not.toContain("三开流玄幻文风");
      expect(xianxia.text).not.toContain("爱吐槽的说书人");
      for (const worker of ["planner", "writer", "reviser", "continuity-auditor"]) {
        const prompt = worker === "writer" ? xianxia : await workerPrompt({ genre: "传统玄幻修仙/系统爽文" }, "zh", "longform-novel", worker);
        expect(prompt.text).toContain("不为凑四字或显得古雅省略必要的字");
        if (worker === "planner") {
          expect(prompt.text).toContain("不把多个阅读重点塞进一句");
          expect(prompt.text).toContain("不当作设定专名照抄");
          expect(prompt.text).toContain("把眼前的危险和之后才要处理的后果排开");
          expect(prompt.text).toContain("一场若只确认或交付既定结果，标「带过」");
        } else {
          expect(prompt.text).toContain("正文换成人物平时会用的叫法");
          expect(prompt.text).toContain("动作写清谁先动、对方有没有来得及躲");
          if (worker === "continuity-auditor") {
            expect(prompt.text).toContain("把身份、记忆和规则挤在一句里的交代");
          } else {
            expect(prompt.text).toContain("让眼前的动作与结果接得上");
            expect(prompt.text).toContain("不替一群人喊出未表达的想法");
            if (worker === "reviser") expect(prompt.text).toContain("不为补感觉延迟作者要求的系统激活与首次兑现");
          }
        }
      }
      expect((await workerPrompt({ genre: "xuanhuan", creationKind: "imitation" })).applied)
        .toEqual(["inkos-long-writing", "inkos-imitation-writing", "inkos-ziling-style"]);

      expect(xianxia.text).not.toContain("用大白话把事说清楚");
      const xianxiaShort = await workerPrompt({ genre: "高武" }, "zh", "short-fiction", "short-fiction-writer");
      expect(xianxiaShort.applied).toEqual(["inkos-short-writing", "inkos-ziling-style"]);

      const urbanGenre = { genre: "都市重生、科技创业、系统流" };
      const urban = await workerPrompt(urbanGenre);
      expect(urban.applied).toEqual(["inkos-long-writing", "inkos-plainspoken-style"]);
      expect(urban.text).toContain("数到亿，左边怎么还有四位？");
      expect(urban.text).toContain("准是哪儿数岔了，他又从个位数起，这回数慢了点，数到亿，左边还是四位。");
      expect(urban.text).toContain("章纲不是按顺序念的清单");
      expect(urban.text).toContain("遥遥领先");
      expect(urban.text).toContain("跟上人物的位置和动作、理解事情的因果或人物眼下的处境");
      expect(urban.text).not.toContain("紫灵风雪流修仙文风");
      for (const worker of ["writer", "reviser", "continuity-auditor"]) {
        const prompt = worker === "writer" ? urban : await workerPrompt(urbanGenre, "zh", "longform-novel", worker);
        expect(prompt.text).toContain("用大白话把事说清楚");
        expect(prompt.text).toContain("不另编一段往事替他找理由");
        expect(prompt.text).toContain("一段陈述正文只在段末放一个句号");
      }
      const short = await workerPrompt({}, "zh-CN", "short-fiction", "short-fiction-writer");
      expect(short.applied).toEqual(["inkos-short-writing", "inkos-plainspoken-style"]);
      expect(short.text).toContain("用大白话把事说清楚");
      for (const prompt of [xianxia, urban]) {
        expect(prompt.text).toContain("让读者跟着人物当下能察觉、能知道的事");
      }
      for (const prompt of [xianxiaShort, short]) {
        expect(prompt.text).toContain("不能把章纲里的信息当作人物已经知道的事");
        expect(prompt.text).toContain("先写他这一轮怎么应对、结果怎样");
        expect(prompt.text).toContain("能从动作或对白看明白的事，不再用旁白或心声解释");
        expect(prompt.text).toContain("结果还需要点明、人物也能确认时，用常用词直说");
      }

      for (const other of [
        await workerPrompt({ genre: "xianxia" }, "en"),
        await workerPrompt({ genre: "urban" }, "en"),
        await workerPrompt({ genre: "玄幻" }, "zh", "interactive-film"),
        await workerPrompt({ genre: "都市" }, "zh", "script"),
      ]) {
        expect(other.applied).not.toContain("inkos-ziling-style");
        expect(other.applied).not.toContain("inkos-plainspoken-style");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails loudly when a required professional skill is unavailable", () => {
    const profile = WorkProfileSchema.parse({
      version: 2,
      id: "script",
      title: "Script",
      description: "Script creation",
      capabilityIds: ["script"],
      requiredSkillIds: ["inkos-script-writing"],
      recommendedSkillIds: [],
      artifactKinds: ["script"],
      confirmation: {
        inferredMutation: "execute",
        explicitRecoverableMutation: "execute",
        destructiveMutation: "confirm",
      },
    });

    expect(() => resolveProfileSkillActivations([], profile)).toThrow(
      'Profile "script" requires unavailable skill(s): inkos-script-writing',
    );
  });

  it("loads a project Skill override through the Work Profile into worker guidance", async () => {
    const root = await mkdtemp(join(tmpdir(), "inkos-skill-flow-"));
    try {
      const skillDir = join(root, ".agents", "skills", "inkos-long-writing");
      await mkdir(skillDir, { recursive: true });
      await writeFile(join(skillDir, "SKILL.md"), [
        "---",
        "name: inkos-long-writing",
        "description: Project long-form method.",
        "---",
        "PROJECT_LONGFORM_METHOD",
      ].join("\n"));

      const loaded = await loadAvailableAgentSkills({ projectRoot: root });
      const registry = createSkillRegistry({ skills: loaded.skills });
      const activations = resolveProfileSkillActivations(
        registry.listSkills(),
        createBuiltInWorkProfileRegistry().require("longform-novel"),
      );
      const messages = appendActivatedSkillGuidance(
        [{ role: "system", content: "worker protocol" }],
        activations,
      );

      expect(activations.map((item) => [item.skill.id, item.skill.source])).toEqual([
        ["inkos-long-writing", "project"],
      ]);
      expect(messages[0]?.content).toContain("PROJECT_LONGFORM_METHOD");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
