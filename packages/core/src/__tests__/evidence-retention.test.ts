import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CreativeEpisodeStore } from "../harness/episode-store.js";
import {
  EVIDENCE_RETENTION_ENV,
  evidenceRetentionCutoff,
  evidenceRetentionPolicy,
} from "../harness/evidence-retention.js";
import { HARNESS_VERSION } from "../harness/contracts.js";

let root: string;
let store: CreativeEpisodeStore;

const OLD = "2026-01-01T00:00:00.000Z";
const RECENT = "2026-12-01T00:00:00.000Z";

function seedEpisode(episodeId: string, workId: string | null, startedAt: string, status: "completed" | "running") {
  store.create({
    version: HARNESS_VERSION,
    id: episodeId,
    workId,
    profileId: "workspace-default",
    status: "running",
    startedAt,
    completedAt: null,
  });
  store.append({
    episodeId, workId, type: "model-call-started", payload: {
      modelCallId: `${episodeId}-call`,
      agent: "writer",
      model: "kimi-k3-1",
      maxTokens: 32768,
      config: { service: "custom", api: "openai-completions", temperature: 0.7, endpoint: "api.example.test" },
      context: { messages: [{ role: "user", content: "未发表的第一章正文" }] },
    },
  }, startedAt);
  store.append({
    episodeId, workId, type: "model-call-completed", payload: {
      modelCallId: `${episodeId}-call`,
      status: "done",
      attempts: 1,
      response: { stopReason: "stop", content: "他推开了门。" },
    },
  }, startedAt);
  if (status === "completed") store.finish(episodeId, "completed", startedAt);
  return episodeId;
}

const startedPayload = (episodeId: string) =>
  store.listEvents(episodeId, "model-call-started")[0]!.payload;
const completedPayload = (episodeId: string) =>
  store.listEvents(episodeId, "model-call-completed")[0]!.payload;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "inkos-evidence-retention-"));
  store = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
});

afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

describe("evidence retention policy", () => {
  it("keeps everything until a window is configured", () => {
    expect(evidenceRetentionPolicy({})).toEqual({ rawContextDays: null });
    expect(evidenceRetentionPolicy({ [EVIDENCE_RETENTION_ENV]: "" })).toEqual({ rawContextDays: null });
    expect(evidenceRetentionPolicy({ [EVIDENCE_RETENTION_ENV]: "0" })).toEqual({ rawContextDays: null });
    expect(evidenceRetentionPolicy({ [EVIDENCE_RETENTION_ENV]: "not-a-number" })).toEqual({ rawContextDays: null });
    expect(evidenceRetentionPolicy({ [EVIDENCE_RETENTION_ENV]: "30" })).toEqual({ rawContextDays: 30 });
    expect(evidenceRetentionCutoff({ rawContextDays: null })).toBeUndefined();
    expect(evidenceRetentionCutoff({ rawContextDays: 1 }, new Date("2026-12-02T00:00:00.000Z")))
      .toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("text-model-request-prepared retention", () => {
  it("keeps the prepared request locally, redacts it on read, and replaces it with a receipt on prune", () => {
    const episodeId = "episode-prepared";
    const requestContent = {
      messages: [
        { role: "system", content: "未发表的请求" },
        { role: "user", content: "继续写" },
      ],
    };
    store.create({
      version: HARNESS_VERSION,
      id: episodeId,
      workId: "book",
      profileId: "workspace-default",
      status: "running",
      startedAt: OLD,
      completedAt: null,
    });
    store.append({
      episodeId, workId: "book", type: "text-model-request-prepared", payload: {
        modelCallId: "prepared-call",
        sha256: "fixture-sha256",
        requestContent,
      },
    }, OLD);
    store.finish(episodeId, "completed", OLD);

    const raw = store.listEvents(episodeId, "text-model-request-prepared")[0]!.payload;
    expect(raw.requestContent).toEqual(requestContent);

    const bytes = Buffer.byteLength(JSON.stringify(requestContent));
    const redacted = store.listEvents(episodeId, "text-model-request-prepared", { redactModelText: true })[0]!.payload;
    expect(redacted.modelCallId).toBe("prepared-call");
    expect(redacted.requestContent).toMatchObject({
      redacted: true, reason: "evidence-retention-policy", field: "requestContent", bytes,
    });
    // Redaction on read is a view, not a write: the stored text is untouched.
    expect(JSON.stringify(store.listEvents(episodeId, "text-model-request-prepared")[0]!.payload))
      .toContain("未发表的请求");

    expect(store.pruneModelContext({ before: RECENT }))
      .toMatchObject({ scannedEvents: 1, prunedEvents: 1 });

    const pruned = store.listEvents(episodeId, "text-model-request-prepared")[0]!.payload;
    expect(pruned).toMatchObject({ modelCallId: "prepared-call", sha256: "fixture-sha256" });
    expect(pruned.requestContent).toMatchObject({
      redacted: true, reason: "evidence-retention-policy", field: "requestContent", bytes,
    });
    expect(JSON.stringify(pruned)).not.toContain("未发表的请求");
  });
});

describe("CreativeEpisodeStore.pruneModelContext", () => {
  it("removes the raw prompt and response text and records what was removed", () => {
    const episodeId = seedEpisode("episode-old", "book", OLD, "completed");
    const result = store.pruneModelContext({ before: RECENT });

    expect(result).toMatchObject({ scannedEvents: 2, prunedEvents: 2 });
    expect(result.prunedBytes).toBeGreaterThan(0);

    const started = startedPayload(episodeId);
    // The structural record survives, so the call is still attributable.
    expect(started).toMatchObject({ agent: "writer", model: "kimi-k3-1", maxTokens: 32768 });
    expect(started.config).toMatchObject({ service: "custom", temperature: 0.7 });
    expect(started.context).toMatchObject({ redacted: true, reason: "evidence-retention-policy", field: "context" });
    expect(JSON.stringify(started)).not.toContain("未发表的第一章正文");

    const completed = completedPayload(episodeId);
    // The envelope says how the call ended; only the produced text is gone.
    expect(completed).toMatchObject({ status: "done", attempts: 1, response: { stopReason: "stop" } });
    expect((completed.response as Record<string, unknown>).content)
      .toMatchObject({ redacted: true, reason: "evidence-retention-policy", field: "response.content" });
    expect(JSON.stringify(completed)).not.toContain("他推开了门。");
  });

  it("is idempotent and reports nothing on a second pass", () => {
    const episodeId = seedEpisode("episode-old", "book", OLD, "completed");
    store.pruneModelContext({ before: RECENT });
    expect(store.pruneModelContext({ before: RECENT })).toMatchObject({ scannedEvents: 2, prunedEvents: 0, prunedBytes: 0 });
    expect(startedPayload(episodeId).context).toMatchObject({ redacted: true });
  });

  it("leaves records inside the window, running episodes and other Works alone", () => {
    const fresh = seedEpisode("episode-fresh", "book", RECENT, "completed");
    const running = seedEpisode("episode-running", "book", OLD, "running");
    const other = seedEpisode("episode-other", "other-book", OLD, "completed");
    const target = seedEpisode("episode-target", "book", OLD, "completed");

    const result = store.pruneModelContext({ before: RECENT, workId: "book" });

    expect(result.prunedEvents).toBe(2);
    expect(JSON.stringify(startedPayload(fresh))).toContain("未发表的第一章正文");
    expect(JSON.stringify(startedPayload(running))).toContain("未发表的第一章正文");
    expect(JSON.stringify(startedPayload(other))).toContain("未发表的第一章正文");
    expect(JSON.stringify(startedPayload(target))).not.toContain("未发表的第一章正文");
  });

  it("reports the scope without changing anything on a dry run", () => {
    const episodeId = seedEpisode("episode-old", "book", OLD, "completed");
    const result = store.pruneModelContext({ before: RECENT, dryRun: true });

    expect(result).toMatchObject({ scannedEvents: 2, prunedEvents: 2 });
    expect(result.prunedBytes).toBeGreaterThan(0);
    expect(JSON.stringify(startedPayload(episodeId))).toContain("未发表的第一章正文");
  });
});
