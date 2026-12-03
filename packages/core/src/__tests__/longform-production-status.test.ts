import { describe, expect, it, vi } from "vitest";
import type { ChapterPipelineResult, PipelineRunner, WriteChaptersOptions } from "../pipeline/runner.js";
import { createReviseChapterTool, createWriteChaptersTool } from "../harness/tools/longform-production.js";

function pipelineFixture(methods: Record<string, unknown>): PipelineRunner {
  return {
    runWithAgentContext: (_options: unknown, task: () => Promise<unknown>) => task(),
    ...methods,
  } as unknown as PipelineRunner;
}

describe("long-form production delivery status", () => {
  it("reports a saved prose pass while projection blocks continuing the batch", async () => {
    const chapter: ChapterPipelineResult = {
      chapterNumber: 1, title: "雨夜", wordCount: 1200,
      review: {
        summary: "待同步状态。", reviewedContentHash: "sha256:final",
        observations: [
          {code:"PROSE_NOTE", category:"quality", assessment:"observation", summary:"一句短评。", evidence:[]},
          {code:"STATE_NOTE", category:"execution", assessment:"unavailable", scope:"state-projection", summary:"状态检查暂不可用。", evidence:[]},
        ],
      },
      pendingStateProjection: {status:"degraded", missingStages:["state-projection"], lastAppliedChapter:0, code:"STATE_VALIDATION_UNAVAILABLE"},
    };
    const tool = createWriteChaptersTool(pipelineFixture({writeChapters:async (_book: string, _count: number, options: WriteChaptersOptions) => {
      options.onStage?.(1, "review", "completed");
      options.onStage?.(1, "save", "completed");
      options.onChapterComplete?.(chapter, 1, 2);
      return [chapter];
    }}), "work");
    const update = vi.fn();
    const result = await tool.execute("write", {instruction:"写两章", startChapterNumber:1, chapterCount:2}, undefined, update);
    const completion = {qualityStatus:"checks_passed", stateProjection:"pending"};
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({details:{chapterProduction:{
      startChapterNumber:1, requestedCount:2, completedCount:1,
      chapters:[{chapterNumber:1, stages:{review:"completed", save:"completed"}, completion}],
    }}}));
    expect(result.details).toMatchObject({...completion, chapterProduction:{chapters:[{completion}]}});
  });

  it("routes explicit regeneration to the fresh-draft runner and rejects excerpt targeting", async () => {
    const regenerateChapter = vi.fn(async () => ({
      chapterNumber: 1, wordCount: 1200, changed: true, observations: [],
      reviewedContentHash: "sha256:reviewed", delivery: {status:"checks_passed"},
    }));
    const tool = createReviseChapterTool(pipelineFixture({regenerateChapter}), "work");

    await expect(tool.execute("regen", {chapterNumber:1, instruction:"按现有章纲重新起草", mode:"regenerate"}, undefined))
      .resolves.toMatchObject({details:{kind:"chapter_revision", mode:"regenerate", changed:true, revisionApplied:true}});
    expect(regenerateChapter).toHaveBeenCalledWith("work", 1, "按现有章纲重新起草");
    await expect(tool.execute("bad-regen", {chapterNumber:1, instruction:"只换这句话", mode:"regenerate", targetText:"旧句"}, undefined))
      .rejects.toMatchObject({code:"CHAPTER_REGENERATE_TARGET_NOT_SUPPORTED"});
  });

  it("reports prose revision, quality review and length delivery separately", async () => {
    const tool = createWriteChaptersTool(pipelineFixture({writeChapters:async () => [{
      chapterNumber:1, title:"雨夜", wordCount:800, revisionApplied:true,
      review:{summary:"仍有一个结构问题", observations:[{code:"SCENE_STRUCTURE_ISSUE", category:"quality", assessment:"issue", summary:"转场缺少落点。", evidence:[]}], reviewedContentHash:"sha256:final"},
      delivery:{status:"needs_revision", measurements:{count:800}, issues:[{code:"CHAPTER_LENGTH_OUT_OF_RANGE",actual:800,minimum:1000}]},
    }]}), "work");

    const result = await tool.execute("write", {instruction:"写第一章", startChapterNumber:1, chapterCount:1}, undefined);
    const message = result.content.find((item) => item.type === "text");
    expect(message?.type === "text" ? message.text : "").toContain("Automatic prose changes were applied.");
    expect(message?.type === "text" ? message.text : "").toContain("Quality review needs attention.");
    expect(result.details).toMatchObject({qualityStatus:"needs_attention", delivery:{status:"needs_revision"}, revisionApplied:true});
  });
});
