import { renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import { renderWriterContext, selectWriterContext, splitAuthorIntent } from "../utils/writer-context.js";
import type { LLMClient } from "../llm/provider.js";
import { describe, expect, it } from "vitest";
import { dedupeLongformParagraphs } from "../utils/longform-context.js";

describe("longform context paragraph deduplication", () => {
  it("removes repeated long prose while keeping distinct facts, short dialogue, and line citations", () => {
    const repeated = "陈平把柜台上的铜钱一枚枚数清，确认数目和昨日记下的一样，随后才把账本收进怀里。";
    const result = dedupeLongformParagraphs([
      `### 当前焦点\n${repeated}\n\n他说：“够了。”\n来源行：第12行`,
      `### 世界设定\n${repeated}\n\n银钱共三十枚，缺一枚也要记账。`,
    ].join("\n\n"));
    expect(result.match(/陈平把柜台上的铜钱/g)).toHaveLength(1);
    expect(result).toContain("当前焦点");
    expect(result).toContain("世界设定");
    expect(result).toContain("他说：“够了。”");
    expect(result).toContain("银钱共三十枚");
    expect(result).toContain("来源行：第12行");
  });

  it.each(["chat", "responses"] as const)("deduplicates source excerpts across the author prefix, direction and reference for %s", apiFormat => {
    const example = "柜台边放着一只缺了脚的木箱，陈平把这一路上攒下来的三十枚铜钱全倒了进去。";
    const changed = example.replace("三十枚", "四十枚");
    const entry = (source: string, excerpt: string) => ({ source, excerpt, protection: "protected" as const, reason: "selected" });
    const entries = [
      entry("story/current_focus.md", example), entry("story/author_intent.md", [example, example].join("\n\n")),
      entry("story/outline/story_frame.md", example + "\n\n" + changed),
    ];
    const view = selectWriterContext(entries, { chapterNumber: 1, memo: { body: "木箱", goal: "还钱", threadRefs: [] } });
    const ctx = { client: { apiFormat } as LLMClient, projectRoot: "." };
    const brief = splitAuthorIntent(ctx, view.direction, "zh");
    const output = [...brief.prefix.map(item => item.content), ...brief.entries.map(item => item.excerpt), renderWriterContext(view, "zh")].join("\n");
    expect(output.split(example)).toHaveLength(2);
    expect(output).toContain(changed);
    const edit = splitAuthorIntent(ctx, entries, "zh");
    const editText = [...edit.prefix.map(item => item.content), renderNarrativeSelectedContext(edit.entries, "zh")].join("\n");
    expect(editText.split(example)).toHaveLength(2);
    expect(editText).toContain(changed);
    expect(renderNarrativeSelectedContext(entries, "zh").split(example)).toHaveLength(2);
    const raw = renderNarrativeSelectedContext([entry("runtime/previous_chapter#1", example + "\n\n" + example)]);
    expect(raw.split(example)).toHaveLength(3);
    expect(entries[1]!.excerpt).toBe(example + "\n\n" + example);
  });
});
