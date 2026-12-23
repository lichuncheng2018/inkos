import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ToolExecution } from "../../../store/chat/types";
import { ChapterProductionProgress } from "../ChapterProductionProgress";
import { ChapterProductionSummary } from "../ToolExecutionSteps";

function exec(details: unknown): ToolExecution {
  return {id:"write",tool:"write_chapters",label:"Write chapters",status:"completed",details,startedAt:1,completedAt:2};
}

describe("ChapterProductionSummary", () => {
  it("shows quality attention separately from an accepted chapter length", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterProductionSummary, {exec:exec({
      kind:"chapter_written", qualityStatus:"needs_attention", revisionApplied:true, delivery:{status:"checks_passed"},
    })}));
    expect(html).toContain("质量");
    expect(html).toContain("需注意");
    expect(html).toContain("篇幅");
    expect(html).toContain("符合要求范围");
    expect(html).toContain("最终正文经过自动修订");
    expect(html).toContain("data-testid=\"chapter-production-summary\"");
  });

  it("shows a length failure independently when quality review found no unresolved issue", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterProductionSummary, {exec:exec({
      kind:"chapters_written", qualityStatus:"checks_passed", revisionApplied:false, delivery:{status:"needs_revision"},
    })}));
    expect(html).toContain("未发现未解决问题");
    expect(html).toContain("超出要求范围");
    expect(html).toContain("最终正文无需自动修订");
    expect(html).not.toContain("快捷修订");
  });

  it("offers quick revision only for the generated chapters with reported issues", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterProductionSummary, {exec:exec({
      kind: "chapters_written", workId: "book", qualityStatus: "needs_attention",
      chapters: [
        {chapterNumber: 4, qualityStatus: "checks_passed"},
        {chapterNumber: 5, qualityStatus: "needs_attention"},
      ],
    })}));
    expect(html).toContain("第 5 章快捷修订");
    expect(html).not.toContain("第 4 章快捷修订");
  });

  it("ignores a legacy opening review in chapter results", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterProductionSummary, {exec:exec({
      kind:"chapter_written", qualityStatus:"checks_passed", revisionApplied:true, delivery:{status:"checks_passed"},
      openingReview:{verdict:"pass",summary:"人物先做了选择，结果清楚。",checks:{
        premise:{assessment:"strong",evidence:"她按住剑柄。",reason:"卖点通过动作出现。"},
      }},
    })}));
    expect(html).not.toContain("首章盲读复核");
    expect(html).not.toContain("卖点通过动作出现");
    expect(html).toContain("最终正文经过自动修订");
  });

  it("shows the final check without automatic polish for new chapters", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterProductionProgress, {
      execution:exec(undefined), isZh:true,
      progress:{startChapterNumber:1, requestedCount:1, completedCount:1, chapters:[{
        chapterNumber:1, stages:{review:"completed","final-check":"completed",save:"completed"},
      }]},
    }));
    expect(html).toContain("正文复核 · 已完成");
    expect(html).not.toContain("整章精修");
    expect(html).not.toContain("精修复核");
  });

  it("shows pending state separately in a namespaced result and in interrupted batch progress", () => {
    const details = {kind:"chapter_written", qualityStatus:"checks_passed", stateProjection:"pending"};
    const summary = renderToStaticMarkup(React.createElement(ChapterProductionSummary, {
      exec:{...exec(details),tool:"longform__write_chapters"},
    }));
    expect(summary).toContain("未发现未解决问题");
    expect(summary).toContain("状态投影待同步");
    const batch = renderToStaticMarkup(React.createElement(ChapterProductionProgress, {
      execution:{...exec(details),status:"error"}, isZh:true,
      progress:{startChapterNumber:1, requestedCount:2, completedCount:1, chapters:[{
        chapterNumber:1, stages:{review:"completed",polish:"completed","polish-check":"completed",save:"completed"},
        completion:{qualityStatus:"checks_passed",stateProjection:"pending"},
      }]},
    }));
    expect(batch).toContain("已保存 1/2 章");
    expect(batch).toContain("整章精修 · 已完成");
    expect(batch).toContain("精修复核 · 已完成");
    expect(batch).toContain("正文检查通过");
    expect(batch).toContain("状态投影待同步");
    expect(batch).not.toContain("可续写");
    expect(batch).not.toContain("读者模拟与修订");
  });

  it("shows readiness separately from prose notes after state is applied", () => {
    const html = renderToStaticMarkup(React.createElement(ChapterProductionProgress, {
      execution:exec(undefined), isZh:false,
      progress:{startChapterNumber:1, requestedCount:1, completedCount:1, chapters:[{
        chapterNumber:1, stages:{save:"completed"},
        completion:{qualityStatus:"needs_attention",stateProjection:"applied"},
      }]},
    }));
    expect(html).toContain("Prose needs attention");
    expect(html).toContain("Story state synchronized, ready to continue");
  });
});
