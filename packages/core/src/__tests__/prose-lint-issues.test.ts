import { describe, expect, it, vi } from "vitest";
import { lintChineseProse, lintNoteEcho, PROSE_LINT_ISSUE_PREFIX, proseLintIssues, proseLintObservations } from "../utils/prose-lint.js";
import { partitionMemoNotes, renderMemoAsNarrativeBlock } from "../utils/narrative-control.js";
import { isPublicationBlockingProse, reviewChapterDraft, routeChapterReviewFinding, selectProseCleanupTargets } from "../pipeline/chapter-review.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";
import { ObservationSchema } from "../models/observation.js";

const rules = (content: string) => lintChineseProse(content).map((finding) => finding.rule);

describe("plan and narrator leaks the prose lint measures", () => {
  it("flags a narrator vouching for a bystander's judgement or motive", () => {
    expect(rules("宋青禾看了他两眼。这杂役前天刚杀了一只妖鼠，出手干净。")).toContain("observer-verdict");
    expect(rules("【也是】周远舟想了想就通了，他本来就想多接坊市的配送活。")).toContain("observer-verdict");
    expect(rules("宋青禾看了他两眼，把木牌推了过来。")).not.toContain("observer-verdict");
  });

  it("flags a choice explained like a memo and a restated mechanism, but not the same words spoken aloud", () => {
    expect(rules("五行杂灵根是他老被卡在瓶颈的根由。")).toContain("choice-rationale");
    expect(rules("腿还在流血，系统只管奖励，不管治伤。")).toContain("rule-narration");
    expect(rules("【这就是我老卡在瓶颈的根由】他笑了一下。")).not.toContain("choice-rationale");
  });

  it("flags a single paragraph that re-reports a whole tally", () => {
    expect(rules("五块灵石到手，加上昨天的赏钱和原本攒的六块，他怀里一共十四块。")).toContain("ledger-recital");
  });

  it("flags an ending that puts the character to bed, but not one that stops on a question", () => {
    expect(rules("青木诀到三会多出什么？\n\n他吹灯躺下，心里踏实得很。")).toContain("settled-ending");
    expect(rules("他吹灯躺下。\n\n青木诀到三，又会多出什么？")).not.toContain("settled-ending");
  });

  it("finds a negative note retold to the reader and ignores the chapter's running facts", () => {
    const notes = "- D4待救药苗不是D1已扶正的两株凝露草，药苗归宗门。\n- 公开气息始终为炼气一层。";
    const content = "这是一批青芽苗，跟前天扶正的两株凝露草不是一回事。\n\n外人看过去，还是炼气一层，不是炼气二层。";
    expect(lintNoteEcho(content, notes)?.quotes).toEqual(["这是一批青芽苗，跟前天扶正的两株凝露草不是一回事。"]);
    expect(lintNoteEcho("他把青芽苗一棵棵栽回新土。", notes)).toBeUndefined();
  });

  it("keeps the deadline in dialogue when a later clause in the same note rules out an event", () => {
    const notes = "- 木牌写初四遣返；初四卯时验气，炼气三层方可留下，本章尚未达到条件。";
    expect(lintNoteEcho("“初四卯时验气，到了炼气三层，留下，没到，遣返。”", notes)).toBeUndefined();
    expect(lintNoteEcho("他尚未达到条件。", notes)?.quotes).toEqual(["他尚未达到条件。"]);
  });
});

describe("measured prose issues in the repair loop", () => {
  it("routes even one mid-paragraph stop to repair and rechecks the revised text", () => {
    const line = "上辈子值夜处理故障，熬到猝死。这辈子才十六岁，又要熬夜。";
    const draft = "# 第1章 值夜\n\n" + line;
    const options = { language: "zh", sourceId: "chapter-1" };
    const issues = proseLintIssues(draft, options);
    expect(issues).toMatchObject([{ code: PROSE_LINT_ISSUE_PREFIX + "mid-paragraph-stop", assessment: "issue" }]);
    expect(issues[0]!.summary).toContain("另起一段");
    expect(selectProseCleanupTargets(draft, 1, { summary: "", observations: issues }).targetLines)
      .toEqual([{ startLine: 3, endLine: 3 }]);
    expect(proseLintIssues(draft.replace("。这", "，这"), options)).toEqual([]);
    expect(proseLintIssues(draft.replace("。这", "。\n\n这"), options)).toEqual([]);
  });

  it("routes a complete spoken line that never received its ending punctuation", () => {
    const spoken = "“师姐，您瞧”";
    const draft = `# 第1章 交差\n\n${spoken}\n\n“哪儿？”\n\n“我……”\n\n他写下“东边”。`;
    const issues = proseLintIssues(draft, { language: "zh", sourceId: "chapter-1" });
    expect(issues).toMatchObject([{ code: `${PROSE_LINT_ISSUE_PREFIX}dialogue-ending`, assessment: "issue" }]);
    expect(issues[0]?.sourceRefs?.map(ref => ref.quote)).toEqual([spoken]);
    expect(selectProseCleanupTargets(draft, 1, { summary: "", observations: issues }).targetLines)
      .toEqual([{ startLine: 3, endLine: 3 }]);
    expect(proseLintIssues(draft.replace("您瞧”", "您瞧。”"), { language: "zh", sourceId: "chapter-1" })).toEqual([]);
    expect(routeChapterReviewFinding(issues[0]!)).toBe("local");
    expect(isPublicationBlockingProse(issues[0]!.code)).toBe(true);
  });

  it("cites every affected line for repair, including dialogue past the first five excerpts", () => {
    const lines = Array.from({ length: 6 }, (_, i) => `第${i + 1}晚了。他还得去喂鱼。`);
    lines.push("“到了三层就留下。没到就走人。”");
    const issues = proseLintIssues(lines.join("\n"), { language: "zh", sourceId: "chapter-1" });
    expect(issues[0]?.sourceRefs?.map(ref => ref.quote)).toEqual(lines);
  });

  const content = "# 第2章 小院\n\n五块灵石到手，加上原本攒的六块，他怀里一共十一块。\n\n他吹灯躺下，心里踏实得很。";

  it("become local quality issues bound to unique quotes of the current draft", () => {
    const targetHash = chapterReviewContentHash(content, 2);
    const issues = proseLintIssues(content, { language: "zh", sourceId: "chapter-2", targetHash });
    expect(issues.map((issue) => issue.code)).toEqual([`${PROSE_LINT_ISSUE_PREFIX}ledger-recital`, `${PROSE_LINT_ISSUE_PREFIX}settled-ending`]);
    for (const issue of issues) {
      expect(ObservationSchema.safeParse(issue).success).toBe(true);
      expect(routeChapterReviewFinding(issue)).toBe("local");
    }
    const targets = selectProseCleanupTargets(content, 2, { summary: "", observations: issues });
    expect(targets.findings).toHaveLength(2);
    expect(targets.targetLines).toEqual([{ startLine: 3, endLine: 3 }, { startLine: 5, endLine: 5 }]);
    expect(proseLintIssues(content, { language: "en", sourceId: "chapter-2" })).toEqual([]);
  });

  it("are not reported a second time as observations once raised", () => {
    const issues = proseLintIssues(content, { language: "zh", sourceId: "chapter-2" });
    const codes = proseLintObservations(content, "zh", "chapter-2", issues).map((item) => item.code);
    expect(codes).not.toContain("prose-lint/ledger-recital");
    expect(codes).not.toContain("prose-lint/settled-ending");
  });

  it("replace an echoed earlier measurement in the review and use the memo's notes", async () => {
    const draft = "他把青芽苗栽回新土，跟前天扶正的两株凝露草不是一回事。";
    const memo = { chapter: 2, goal: "救活药苗", threadRefs: [], body: "## 场次\n他救活药苗。\n\n## 备注\n- 待救药苗不是已扶正的两株凝露草。" };
    const stale = { code: `${PROSE_LINT_ISSUE_PREFIX}settled-ending`, summary: "旧的", evidence: [], assessment: "issue" as const };
    const result = await reviewChapterDraft({
      book: { genre: "xianxia" }, bookDir: "", chapterNumber: 2, output: { content: draft },
      controlInput: { contextPackage: { chapter: 2, selectedContext: [] } }, chapterMemo: memo as never,
      lengthSpec: { target: 2000, countingMode: "zh_chars" } as never, initialUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      auditor: { auditChapter: vi.fn().mockResolvedValue({ summary: "", observations: [stale] }) },
      assertNotEmpty: () => {}, addUsage: (left) => left,
    });
    expect(result.review.observations.map((item) => item.code)).toEqual([`${PROSE_LINT_ISSUE_PREFIX}note-echo`]);
    expect(result.review.observations[0]?.targetHash).toBe(chapterReviewContentHash(draft, 2));
  });
});

describe("negative constraints never reach the writer as beats", () => {
  it("moves a ruled-out clause from the beats into the notes and keeps the rest of the sentence", () => {
    const memo = { chapter: 3, goal: "布成护院阵", threadRefs: [], body: [
      "## 场次", "阵成后小院有了防护。他当天完成布置，没有另造袭击来验证。", "夜里他照常睡觉，不用再熬夜打坐。",
      "## 备注", "- D5阵材花6块。",
    ].join("\n") };
    const { task, notes } = renderMemoAsNarrativeBlock(memo as never, "zh");
    expect(task).toContain("他当天完成布置。");
    expect(task).not.toContain("另造袭击");
    expect(task).toContain("不用再熬夜打坐");
    expect(notes).toBe("- D5阵材花6块。\n- 本章不发生：没有另造袭击来验证");
  });

  it("hands the writer its figures apart from what must not happen", () => {
    expect(partitionMemoNotes("- D5阵材花6块，章末现金1块。\n- 林清芷D7才登场。\n- 本章不重演救苗。")).toEqual({
      facts: "- D5阵材花6块，章末现金1块。",
      limits: "- 林清芷D7才登场。\n- 本章不重演救苗。",
    });
  });
});
