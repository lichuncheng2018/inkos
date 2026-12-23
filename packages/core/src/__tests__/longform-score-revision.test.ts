import { describe, expect, it } from "vitest";
import { hydrateActivatedSkillGuidance } from "../agent/skill-tool.js";
import { DEFAULT_REVISE_MODE } from "../agents/reviser.js";
import { getPlannerMemoSystemPrompt } from "../agents/planner-prompts.js";
import { longformPromptContract } from "../agents/longform-prompt-contract.js";
import { createBuiltInWorkProfileRegistry } from "../harness/builtin-profiles.js";
import { buildHarnessSystemPrompt } from "../harness/system-prompt.js";
import { createReviseChapterTool, createWriteChaptersTool } from "../harness/tools/longform-production.js";
import { loadBuiltinAgentSkills, resolveProfileSkillActivations } from "../skills/index.js";

describe("longform high-score generation and revision path", () => {
  it("gives the planner a reader-facing opening and payoff without delaying the premise to chapter two", async () => {
    const { skills } = await loadBuiltinAgentSkills();
    const profile = createBuiltInWorkProfileRegistry().require("longform-novel");
    const active = await hydrateActivatedSkillGuidance(resolveProfileSkillActivations(skills, profile), "Plan chapter one.", "planner");
    const readerContract = active?.flatMap((item) => item.resources).find((resource) =>
      resource.path === "references/reader-contract-and-progression.md");
    expect(readerContract?.body).not.toMatch(/in chapter two, demonstrate/i);
    expect(readerContract?.body).toContain("In chapter one, show any payoff the author or outline promises actually happening");

    const zh = getPlannerMemoSystemPrompt("zh");
    const en = getPlannerMemoSystemPrompt("en");
    expect(zh.split("## 二、场次")[0]).toMatch(/读者最想看[\s\S]+首场第一拍[\s\S]+当章结果/);
    expect(en.split("## 2. Scenes")[0]).toMatch(/reader most wants to see[\s\S]+first beat of the first scene[\s\S]+result in this chapter/);
    expect(zh).toContain("第一场从人物已经拿到的具体结果开始");
    expect(zh).toContain("随后倒回结果发生的那一刻");
    expect(zh).toContain("只有既有关系或记忆确实能接住这个念头时才用");
    expect(zh).toContain("不为了增加趣味临时编旧事");
    expect(zh).not.toContain("一个有画面的出生记忆");
    expect(longformPromptContract("reviewer", "zh")).toContain("同一结果若先展示、又解释、再换句话说一遍，应标出两处");
    expect(longformPromptContract("writer", "zh")).toContain("生活场景、人物心里话、普通动作和买卖往来，优先用今天仍会自然说出口的词");
    expect(longformPromptContract("writer", "zh")).toContain("像“排头一个、其一、遂、欲、乃知”这类仿古或过分书面的说法");
    expect(longformPromptContract("reviewer", "zh")).toContain("且换成“最先、第一样收的、于是、想、才知道”会更像人物当下说话");
    expect(longformPromptContract("reviewer", "zh")).toContain("专名、古籍原文、正式文书和人物故意端着说话不因古雅而报错");
    expect(en).toContain("begin with the concrete gain already in hand");
  });

  it("plans concrete events and delegates prose cleanup to the writing pipeline without extra revision calls", () => {
    expect(DEFAULT_REVISE_MODE).toBe("spot-fix");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("先定本章目标");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("事件应推进目标、阻碍目标");
    expect(getPlannerMemoSystemPrompt("zh")).not.toContain("其余写当天的活计");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("取出名称和实际作用");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("尚未取得的收益保留条件");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("三到五条，每条一句");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("不额外安排情绪或关系变化来装点结果");
    expect(getPlannerMemoSystemPrompt("zh")).not.toContain("章纲里不排体内感受、心理活动和感想");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("不套用固定的目标、阻力、体感、领悟、代价顺序");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("不要把“每章安排一处由事件推动的情绪或关系变化”当成配额");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("即使它当场没有引出新任务");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("时序、知情先后或承诺容易错位的场面就排清关键衔接");
    expect(getPlannerMemoSystemPrompt("zh")).not.toContain("接住结果的那一下");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("不要求每份所得都紧接着被使用");
    expect(getPlannerMemoSystemPrompt("zh")).toContain("不强行追加期待");
    expect(getPlannerMemoSystemPrompt("zh")).not.toContain("最后一拍只留下下一件");
    // Autonomous planning: dealings with other people become a scene, not one line in a solo chapter.
    expect(getPlannerMemoSystemPrompt("zh", true)).toContain("排成一场有人在场的戏");
    expect(getPlannerMemoSystemPrompt("zh", true)).toContain("也不为凑戏另加反派、冲突或无关的人");
    expect(getPlannerMemoSystemPrompt("zh", true)).toContain("刚冒出一个让人想往下看的盼头");
    expect(getPlannerMemoSystemPrompt("en")).toContain("do not turn it into a fixed sequence of aim, resistance, sensation, insight and cost");
    expect(getPlannerMemoSystemPrompt("en")).toContain("First set the chapter goal");
    expect(getPlannerMemoSystemPrompt("en")).toContain("Events should advance the goal, obstruct it");
    expect(getPlannerMemoSystemPrompt("en")).toContain("the author's concrete effect or named future unlock");
    expect(getPlannerMemoSystemPrompt("en")).toContain("A reaction is not required after every result");
    expect(getPlannerMemoSystemPrompt("en")).toContain("do not require every gain to be immediately used");
    expect(getPlannerMemoSystemPrompt("en")).toContain("do not force a teaser");
    expect(getPlannerMemoSystemPrompt("en")).not.toContain("last beat names only the next concrete thing");
    expect(getPlannerMemoSystemPrompt("en")).toContain("Show the visible result of progress");
    expect(getPlannerMemoSystemPrompt("en")).toContain("Keep future benefits conditional");
    expect(getPlannerMemoSystemPrompt("en")).toContain("Do not treat “Give the chapter an earned emotional movement” as a quota");

    const registry = createBuiltInWorkProfileRegistry();
    const longform = buildHarnessSystemPrompt({
      profile: registry.require("longform-novel"),
      work: null,
      language: "zh",
    });
    expect(longform).toContain("只有用户提出进一步修订时，才调用 revise_chapter");
    expect(longform).toContain("若管线暂停，报告真实原因和候选恢复信息");
    expect(longform).toContain("写章管线负责自动审核");
    expect(longform).toContain("有原文依据的定点修订");
    expect(longform).not.toContain("写完一章后保持初稿");
    expect(longform).toContain("mode 必须是 spot-fix");
    expect(longform).toContain("朱雀");
    expect(buildHarnessSystemPrompt({
      profile: registry.require("longform-novel"),
      work: null,
      language: "en",
    })).toContain("Call revise_chapter only if the user asks for a further revision");
    expect(buildHarnessSystemPrompt({
      profile: registry.require("longform-novel"),
      work: null,
      language: "en",
    })).toContain("owns automatic review and any focused revisions grounded in the prose");
    expect(buildHarnessSystemPrompt({
      profile: registry.require("short-fiction"),
      work: null,
      language: "zh",
    })).not.toContain("## 长篇正文");

    const pipeline = {} as never;
    expect(createWriteChaptersTool(pipeline, "book").description).toContain("applies focused revisions supported by the cited source");
    expect(createWriteChaptersTool(pipeline, "book").description).toContain("stopped range preserves already published chapters");
    expect(createWriteChaptersTool(pipeline, "book").description).toContain("Call revise_chapter separately only if the user requests a revision.");
    expect(createReviseChapterTool(pipeline, "book").description).toContain("Default mode is spot-fix");
    expect(createReviseChapterTool(pipeline, "book").description).toContain("AIGC/Zhuque");
  });
});
