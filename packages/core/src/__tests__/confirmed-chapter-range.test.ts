import { describe, expect, it } from "vitest";
import { assertWithinConfirmedChapterRange, confirmedChapterRange } from "../agent/chapter-production-scope.js";

const TOOL = "longform__write_chapters";
const confirmed = (parameters: Record<string, unknown>, extra: { replayOnly?: boolean; actionId?: string } = {}) =>
  confirmedChapterRange({ actionId: extra.actionId ?? "write_chapters", parameters, ...(extra.replayOnly ? { replayOnly: true } : {}) });

describe("confirmed chapter range guard", () => {
  it("derives the approved range from a confirmed write_chapters action", () => {
    expect(confirmed({ startChapterNumber: 3 })).toEqual({ actionId: "write_chapters", first: 3, last: 3 });
    expect(confirmed({ startChapterNumber: 3, chapterCount: 2 })).toEqual({ actionId: "write_chapters", first: 3, last: 4 });
  });

  it("applies no range to other actions, recovered replays or malformed parameters", () => {
    expect(confirmed({ startChapterNumber: 3 }, { actionId: "revise_chapter" })).toBeUndefined();
    expect(confirmed({ startChapterNumber: 3 }, { replayOnly: true })).toBeUndefined();
    expect(confirmed({ startChapterNumber: "3" })).toBeUndefined();
    expect(confirmed({ startChapterNumber: 3, chapterCount: 0 })).toBeUndefined();
    expect(confirmedChapterRange(undefined)).toBeUndefined();
  });

  it("rejects a resumed write that would add the chapter after a confirmed write-next", () => {
    const range = confirmed({ startChapterNumber: 3, chapterCount: 1 });
    expect(() => assertWithinConfirmedChapterRange(range, TOOL, { startChapterNumber: 4, chapterCount: 1 }))
      .toThrow(expect.objectContaining({ code: "CONFIRMED_CHAPTER_RANGE_EXCEEDED", confirmedRange: [3, 3], requestedRange: [4, 4] }));
    expect(() => assertWithinConfirmedChapterRange(range, TOOL, { startChapterNumber: 3, chapterCount: 2 }))
      .toThrow(expect.objectContaining({ code: "CONFIRMED_CHAPTER_RANGE_EXCEEDED" }));
  });

  it("covers every chapter writer regardless of its capability prefix", () => {
    const range = confirmed({ startChapterNumber: 3 });
    expect(() => assertWithinConfirmedChapterRange(range, "adaptation__write_chapters", { startChapterNumber: 4 }))
      .toThrow(expect.objectContaining({ code: "CONFIRMED_CHAPTER_RANGE_EXCEEDED", requestedRange: [4, 4] }));
    expect(() => assertWithinConfirmedChapterRange(range, "write_chapters", { startChapterNumber: 4 }))
      .toThrow(expect.objectContaining({ code: "CONFIRMED_CHAPTER_RANGE_EXCEEDED" }));
  });

  it("rejects a write without an explicit start chapter, which would default to the next chapter", () => {
    const range = confirmed({ startChapterNumber: 3 });
    expect(() => assertWithinConfirmedChapterRange(range, TOOL, {}))
      .toThrow(expect.objectContaining({ code: "CONFIRMED_CHAPTER_RANGE_EXCEEDED", requestedRange: null }));
    expect(() => assertWithinConfirmedChapterRange(range, TOOL, { startChapterNumber: "4" }))
      .toThrow(expect.objectContaining({ code: "CONFIRMED_CHAPTER_RANGE_EXCEEDED", requestedRange: null }));
  });

  it("allows finishing chapters inside the confirmed range and leaves other tools alone", () => {
    const range = confirmed({ startChapterNumber: 3, chapterCount: 3 });
    expect(() => assertWithinConfirmedChapterRange(range, TOOL, { startChapterNumber: 5 })).not.toThrow();
    expect(() => assertWithinConfirmedChapterRange(range, TOOL, { startChapterNumber: 4, chapterCount: 2 })).not.toThrow();
    expect(() => assertWithinConfirmedChapterRange(range, "longform__revise_chapter", { startChapterNumber: 9 })).not.toThrow();
    expect(() => assertWithinConfirmedChapterRange(undefined, TOOL, { startChapterNumber: 9 })).not.toThrow();
  });
});
