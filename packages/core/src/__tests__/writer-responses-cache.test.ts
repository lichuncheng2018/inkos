import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WriterAgent } from "../agents/writer.js";
import { ReviserAgent } from "../agents/reviser.js";
import { createLLMClient } from "../llm/provider.js";
import { createInitialRuntimeState } from "../state/runtime-state-store.js";
import { withExecutionEvidence } from "../harness/execution-evidence.js";

afterEach(() => vi.unstubAllGlobals());

it.each(["custom:relay", "custom"])("keeps the book prefix across streamed Responses calls via %s", async service => {
  const root = await mkdtemp(join(tmpdir(), "inkos-cache-"));
  const book = { id: "lantern", title: "灯影", language: "zh", genre: "修仙", platform: "fixture", status: "active",
    targetChapters: 3, chapterWordCount: 500, autonomousLongform: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" } as const;
  const model = "gpt-6.3-astra";
  const client = createLLMClient({ provider: "openai", configSource: "studio", service, model, apiKey: "fixture",
    baseUrl: "https://example.test/v1", apiFormat: "responses", stream: true, thinkingBudget: 0 });
  const ctx = { projectRoot: root, bookId: book.id, client, model };
  const brief = "灯只在持灯人手里点亮。".repeat(300);
  const input = (chapter: number) => ({
    book, bookDir: root, chapterNumber: chapter, chapterIntent: "点灯",
    chapterMemo: { chapter, goal: "点灯", body: "许印点灯。", threadRefs: [] },
    contextPackage: { chapter, selectedContext: [
      { source: "story/current_focus.md", reason: "focus", protection: "protected" as const, excerpt: "本章焦点" + chapter },
      { source: "story/author_intent.md", reason: "direction", protection: "protected" as const, excerpt: brief },
    ] },
  });
  const requests: Array<{ prompt_cache_key?: string; input: Array<{role: string; content: unknown}>; tools?: {name: string}[] }> = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const name = body.tools?.[0]?.name;
    const text = requests.length === 3 ? "【第1处】\n许印挑亮灯芯。" : "第1章 点灯\n\n许印点灯。";
    const args = name === "submit_chapter_edit_ranges" ? { ranges: [{ startLine: 1, endLine: 1 }] }
      : { factOps: { upsert: [] }, hookOps: { upsert: [], resolve: [] },
        chapterSummary: { title: "点灯", characters: "许印", events: "点灯", stateChanges: "亮灯", hookActivity: "", mood: "平静", chapterType: "开篇" } };
    const item = name ? { type: "function_call", id: "fc_x", call_id: "call_x", name, arguments: JSON.stringify(args) }
      : { type: "message", id: "msg_x", content: [{ type: "output_text", text }] };
    const events = [{ type: "response.output_item.added", item: name ? { ...item, arguments: "" } : item },
      name ? { type: "response.function_call_arguments.delta", delta: JSON.stringify(args) } : { type: "response.output_text.delta", delta: text },
      { type: "response.output_item.done", item }, { type: "response.completed", response: { status: "completed" } }];
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "Content-Type": "text/event-stream" } });
  });
  try {
    const writer = new WriterAgent(ctx);
    const baselineSnapshot = await createInitialRuntimeState({ bookDir: root, language: "zh" });
    await writeFile(join(root, "story/book_rules.md"), "第三人称。", "utf8");
    await writeFile(join(root, "story/book_rules.json"), JSON.stringify({ version: "2", narrativePerson: "第三人称",
      protagonist: { name: "许印", personalityLock: [], behavioralConstraints: [] }, prohibitions: [], enableFullCastTracking: false, allowedDeviations: [] }), "utf8");
    const draft = await withExecutionEvidence(() => {}, () => writer.draftChapter(input(1)), undefined, null, "写第一章");
    const revised = await new ReviserAgent(ctx).reviseChapter(root, draft.content, 1, [], "spot-fix", undefined,
      { language: "zh", contextPackage: input(1).contextPackage, proseChannel: "text" });
    await writer.settleChapterState({ ...input(1), title: draft.title, content: revised.revisedContent, baselineSnapshot });
    await withExecutionEvidence(() => {}, () => writer.draftChapter(input(2)), undefined, null, "继续写第二章");
    expect(requests.map(r => r.tools?.[0]?.name)).toEqual([undefined, "submit_chapter_edit_ranges", undefined, "submit_runtime_state_delta", undefined]);
    expect(requests[0]!.prompt_cache_key).toBeTruthy();
    for (const request of requests) {
      expect(request.prompt_cache_key).toEqual(requests[0]!.prompt_cache_key);
      expect(request.input[0]).toEqual(requests[0]!.input[0]);
      expect(request.input[0]?.role).toBe("user");
      expect(JSON.stringify(request.input[0])).toContain(brief);
      expect(request.input[1]?.role).toBe("system");
      expect(JSON.stringify(request.input.slice(1))).not.toContain(brief);
    }
    expect(JSON.stringify(requests[0]!.input[1])).toContain("写第一章");
    expect(JSON.stringify(requests[4]!.input)).toContain("本章焦点2");
    expect(JSON.stringify(requests[4]!.input)).toContain("继续写第二章");
    const other = new WriterAgent({ ...ctx, bookId: "another-book" });
    await other.draftChapter({ ...input(1), book: { ...book, id: "another-book" } });
    expect(requests[5]!.prompt_cache_key).toBeTruthy();
    expect(requests[5]!.prompt_cache_key).not.toEqual(requests[0]!.prompt_cache_key);
    await writer.draftChapter({ ...input(1), contextPackage: { chapter: 1, selectedContext: [] } });
    expect(requests[6]!.prompt_cache_key).toBeUndefined();
    expect(JSON.stringify(requests[6])).not.toContain(brief);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
