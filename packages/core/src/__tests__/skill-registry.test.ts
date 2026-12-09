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
import { createWorkManifest, saveWorkManifest } from "../harness/work-store.js";
import { chapterRevisionCandidate } from "../pipeline/chapter-revision-candidate.js";
import { readAuthorVoiceSamples } from "../utils/writer-context.js";
import { buildLengthSpec } from "../utils/length-metrics.js";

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

  it("uses one author voice for every Chinese prose work regardless of genre", async () => {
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
      expect(xianxia.applied).toEqual(["inkos-long-writing", "inkos-author-style"]);
      expect(xianxia.text).toContain("# 作者个人文风");
      expect(xianxia.text).not.toContain("三开流玄幻文风");
      expect(xianxia.text).not.toContain("紫灵风雪流修仙文风");
      for (const worker of ["planner", "writer", "reviser", "continuity-auditor"]) {
        const prompt = worker === "writer" ? xianxia : await workerPrompt({ genre: "传统玄幻修仙/系统爽文" }, "zh", "longform-novel", worker);
        expect(prompt.text).toContain("适用于所有中文小说正文");
        if (worker === "planner") {
          expect(prompt.text).toContain("普通事情简要交代，关键变化和它带来的收益要充分兑现");
          expect(prompt.text).not.toContain("### 我的个人文风要求");
        } else {
          expect(prompt.text).toContain("我没有什么小说写作经验");
          if (worker === "continuity-auditor") {
            expect(prompt.text).toContain("真正需要处理的是");
          } else {
            expect(prompt.text).toContain("不要把我的表达习惯当成必须逐条执行的写作规则");
          }
        }
      }
      expect((await workerPrompt({ genre: "xuanhuan", creationKind: "imitation" })).applied)
        .toEqual(["inkos-long-writing", "inkos-imitation-writing", "inkos-author-style"]);

      const xianxiaShort = await workerPrompt({ genre: "高武" }, "zh", "short-fiction", "short-fiction-writer");
      expect(xianxiaShort.applied).toEqual(["inkos-short-writing", "inkos-author-style"]);

      const urbanGenre = { genre: "都市重生、科技创业、系统流" };
      const urban = await workerPrompt(urbanGenre);
      expect(urban.applied).toEqual(["inkos-long-writing", "inkos-author-style"]);
      expect(urban.text).toContain("# 作者个人文风");
      expect(urban.text).toContain("普通事情直接交代，重要收益充分兑现。");
      expect(urban.text).toContain("张椿承又看了一眼面板，突破了？这才过去多久？？");
      expect(urban.text).toContain("这一觉睡到了天亮，青木诀一直在运转，以后不用刻意修炼了。");
      for (const worker of ["writer", "reviser", "continuity-auditor"]) {
        const prompt = worker === "writer" ? urban : await workerPrompt(urbanGenre, "zh", "longform-novel", worker);
        expect(prompt.text).toContain("不要刻意设计句式");
        expect(prompt.text).not.toContain("普通正文每段最多80字");
      }
      const short = await workerPrompt({}, "zh-CN", "short-fiction", "short-fiction-writer");
      expect(short.applied).toEqual(["inkos-short-writing", "inkos-author-style"]);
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
        expect(other.applied).not.toContain("inkos-author-style");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps author voice samples to the prose workers of the enabled work and refreshes them on every read", async () => {
    const root = await mkdtemp(join(tmpdir(), "inkos-author-voice-"));
    try {
      const client = createLLMClient({ service: "custom", configSource: "studio", provider: "openai", model: "test-model", baseUrl: "https://example.invalid/v1", apiKey: "fixture", apiFormat: "chat", stream: true, temperature: 0, thinkingBudget: 0 });
      const writeSamples = (workId: string, body: unknown) => writeFile(
        join(root, "works", workId, "source", "story", "author_voice_samples.json"),
        JSON.stringify(body),
      );
      const sample = (overrides: Record<string, unknown> = {}) => ({
        id: "narr-01", enabled: true, provenance: "author-written", use: "narration",
        source: "第1章原稿", text: "他没接话，先把账本翻回上一页。", ...overrides,
      });
      await saveWorkManifest(root, createWorkManifest({ id: "voice-work", title: "Voice Work", profileId: "longform-novel", language: "zh" }));
      await saveWorkManifest(root, createWorkManifest({ id: "other-work", title: "Other Work", profileId: "longform-novel", language: "zh" }));
      await saveWorkManifest(root, createWorkManifest({ id: "english-work", title: "English Work", profileId: "longform-novel", language: "en" }));
      await mkdir(join(root, "works", "voice-work", "source", "story"), { recursive: true });
      await mkdir(join(root, "works", "other-work", "source", "story"), { recursive: true });
      await mkdir(join(root, "works", "english-work", "source", "story"), { recursive: true });
      await writeSamples("voice-work", { enabled: true, samples: [sample()] });
      await writeSamples("other-work", { enabled: false, samples: [sample({ id: "other-01" })] });
      await writeSamples("english-work", { enabled: true, samples: [sample({ id: "en-01" })] });

      const run = async (worker: string, workId = "voice-work", options: { readonly professionalGuidance?: boolean; readonly skillAudience?: string; readonly authorVoice?: boolean } = {}) => {
        const work = createWorkManifest({ id: workId, title: workId, profileId: "longform-novel", language: workId === "english-work" ? "en" : "zh" });
        const applied: Array<Record<string, unknown>> = [];
        const messages = await withExecutionEvidence(
          (type, payload) => { if (type === "author-voice-samples-applied") applied.push(payload); },
          () => prepareWorkerMessages({ client, projectRoot: root, bookId: workId }, [
            ...(worker === "planner" ? [{ role: "system" as const, content: getPlannerMemoSystemPrompt("zh") }] : []),
            { role: "user", content: "处理本章。" },
          ], 128, worker, options.professionalGuidance ?? true, options.skillAudience, true, options.authorVoice),
          createBuiltInWorkProfileRegistry().require("longform-novel"),
          work,
        );
        return { applied, text: messages.map((message) => message.content).join("\n") };
      };

      const narration = "他没接话，先把账本翻回上一页。";
      for (const worker of ["writer", "reviser", "continuity-auditor"]) {
        const prompt = await run(worker);
        expect(prompt.text).toContain("## 作者真实文风样本");
        expect(prompt.text).toContain(narration);
        // Only the id, category, provenance level and quoted text reach the model.
        expect(prompt.text).not.toContain("第1章原稿");
        expect(prompt.text).toContain("例句供理解语气");
        expect(prompt.text).toContain("人名、设定、数字、能力、时序和情节都从本章正典取");
        expect(prompt.applied).toHaveLength(1);
        expect(prompt.applied[0]).toMatchObject({ worker, workId: "voice-work" });
        expect(prompt.applied[0]!.samples).toEqual([
          { id: "narr-01", provenance: "author-written", applicability: "narration", hash: expect.any(String) },
        ]);
      }

      // Reader blind reads, planner, settler, source selection and fact-check turns stay isolated.
      for (const isolated of [
        await run("reader-simulator"),
        await run("planner"),
        await run("writer", "voice-work", { skillAudience: "settler" }),
        await run("source-locator"),
        await run("continuity-auditor", "voice-work", { professionalGuidance: false }),
      ]) {
        expect(isolated.text).not.toContain("## 作者真实文风样本");
        expect(isolated.applied).toEqual([]);
      }
      // Only this Work's file is read: another Work's enabled file never leaks in.
      expect((await run("writer", "voice-work")).text).toContain(narration);
      await writeSamples("other-work", { enabled: true, samples: [sample({ id: "other-01", text: "另一本书的句子。" })] });
      expect((await run("writer", "other-work")).text).toContain("另一本书的句子。");
      expect((await run("writer", "voice-work")).text).not.toContain("另一本书的句子。");
      // A disabled file, and an English work, change nothing.
      await writeSamples("other-work", { enabled: false, samples: [sample({ id: "other-01", text: "另一本书的句子。" })] });
      expect((await run("writer", "other-work")).text).not.toContain("## 作者真实文风样本");
      expect((await run("writer", "english-work")).text).not.toContain("## 作者真实文风样本");
      // A file that no longer parses must fail loudly, not degrade to "no samples".
      await writeFile(join(root, "works", "other-work", "source", "story", "author_voice_samples.json"), "{ broken");
      await expect(run("writer", "other-work")).rejects.toThrow(/not valid JSON/);
      await writeSamples("other-work", { enabled: false, samples: [sample({ id: "other-01" })] });

      // An authorised structured prose rewrite keeps the samples even without Skills.
      const structured = await run("reviser", "voice-work", { professionalGuidance: false, skillAudience: undefined, authorVoice: true });
      expect(structured.text).toContain("## 作者真实文风样本");

      // Editing a reference refreshes the digest and the quote at once.
      const first = await readAuthorVoiceSamples(root, "voice-work");
      await writeSamples("voice-work", { enabled: true, samples: [sample({ text: "她把灯芯拨亮，照着桌上的欠条。" })] });
      const second = await readAuthorVoiceSamples(root, "voice-work");
      expect(second!.digest).not.toBe(first!.digest);
      expect(second!.guidance).not.toContain(narration);
      expect((await run("writer")).text).toContain("她把灯芯拨亮，照着桌上的欠条。");

      // Stopping the file stops the guidance and the evidence; nothing stale survives.
      await writeSamples("voice-work", { enabled: false, samples: [sample({ text: "她把灯芯拨亮，照着桌上的欠条。" })] });
      expect(await readAuthorVoiceSamples(root, "voice-work")).toBeUndefined();
      const stopped = await run("writer");
      expect(stopped.text).not.toContain("## 作者真实文风样本");
      expect(stopped.applied).toEqual([]);

      // Provenance that cannot prove the author owns the wording is archived, never sent.
      for (const provenance of ["mixed-unlocated", "ai-analysis", "unknown"]) {
        await writeSamples("voice-work", { enabled: true, samples: [sample({ provenance, text: "这句来历不明。" })] });
        expect(await readAuthorVoiceSamples(root, "voice-work")).toBeUndefined();
        expect((await run("writer")).text).not.toContain("这句来历不明。");
      }

      // An excerpt must exist verbatim in the full text.
      await writeSamples("voice-work", { enabled: true, samples: [sample({ excerpt: "不在这段原文里" })] });
      await expect(readAuthorVoiceSamples(root, "voice-work")).rejects.toThrow(/literal substring/);
      // Duplicate ids and a broken file fail loudly rather than degrading silently.
      await writeSamples("voice-work", { enabled: true, samples: [sample(), sample()] });
      await expect(readAuthorVoiceSamples(root, "voice-work")).rejects.toThrow(/repeat id narr-01/);
      await writeFile(join(root, "works", "voice-work", "source", "story", "author_voice_samples.json"), "{ not json");
      await expect(readAuthorVoiceSamples(root, "voice-work")).rejects.toThrow(/not valid JSON/);

      // A changed digest invalidates a saved candidate; a work without samples keeps its old one.
      const lengthSpec = buildLengthSpec(3000, "zh");
      const saved = await chapterRevisionCandidate({ projectRoot: root, bookId: "voice-work", chapterNumber: 3, source: "原文", authorRequest: "改顺", lengthSpec });
      await saved.record("候选正文", "第三章");
      expect(saved.current()?.content).toBe("候选正文");
      await writeSamples("voice-work", { enabled: true, samples: [sample({ text: "他把门带上，屋里只剩算盘声。" })] });
      const digest = (await readAuthorVoiceSamples(root, "voice-work"))!.digest;
      const changed = await chapterRevisionCandidate({ projectRoot: root, bookId: "voice-work", chapterNumber: 3, source: `原文\n${JSON.stringify({ authorVoiceDigest: digest })}`, authorRequest: "改顺", lengthSpec });
      expect(changed.current()).toBeUndefined();
      const unchanged = await chapterRevisionCandidate({ projectRoot: root, bookId: "other-work", chapterNumber: 3, source: "原文", authorRequest: "改顺", lengthSpec });
      await unchanged.record("旧候选", "第三章");
      const resumed = await chapterRevisionCandidate({ projectRoot: root, bookId: "other-work", chapterNumber: 3, source: "原文", authorRequest: "改顺", lengthSpec });
      expect(resumed.current()?.content).toBe("旧候选");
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
