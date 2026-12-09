import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { HARNESS_VERSION } from "../harness/contracts.js";
import { CreativeEpisodeStore } from "../harness/episode-store.js";

const roots: string[] = [];
const stores: CreativeEpisodeStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function createStore() {
  const root = await mkdtemp(join(tmpdir(), "inkos-episode-delete-"));
  roots.push(root);
  const store = new CreativeEpisodeStore(join(root, ".inkos", "harness.sqlite"));
  stores.push(store);
  return store;
}

function episode(id: string, workId: string | null, status: "running" | "completed" = "completed") {
  return {
    version: HARNESS_VERSION,
    id,
    workId,
    profileId: "longform-novel",
    status,
    startedAt: "2026-12-03T00:00:00.000Z",
    completedAt: status === "running" ? null : "2026-12-03T00:01:00.000Z",
  } as const;
}

describe("CreativeEpisodeStore.deleteForWork", () => {
  it("deletes a work's episode history and preserves other works", async () => {
    const store = await createStore();
    store.create(episode("alpha-episode", "alpha"));
    store.append({ episodeId: "alpha-episode", workId: "alpha", type: "action-started", payload: { parameters: { workId: "alpha" } } });
    store.append({ episodeId: "alpha-episode", workId: "alpha", type: "action-completed", payload: {} });
    store.create(episode("beta-episode", "beta"));
    store.append({ episodeId: "beta-episode", workId: "beta", type: "action-completed", payload: { private: "beta" } });

    expect(store.deleteForWork("alpha")).toEqual({ deletedEpisodes: 1, deletedEvents: 2 });
    expect(() => store.requireEpisode("alpha-episode")).toThrow();
    expect(store.requireEpisode("beta-episode").workId).toBe("beta");
    expect(store.listEvents("beta-episode")).toHaveLength(1);
  });

  it.each(["workId", "bookId", "projectId"] as const)(
    "recognizes legacy unbound episodes by action parameters.%s",
    async (field) => {
      const store = await createStore();
      store.create(episode("legacy-episode", null));
      store.append({
        episodeId: "legacy-episode",
        workId: null,
        type: "action-started",
        payload: { parameters: { [field]: "alpha" } },
      });

      expect(store.deleteForWork("alpha")).toEqual({ deletedEpisodes: 1, deletedEvents: 1 });
      expect(() => store.requireEpisode("legacy-episode")).toThrow();
    },
  );

  it("removes only target events from an episode bound to another work", async () => {
    const store = await createStore();
    store.create(episode("mixed-episode", "beta"));
    store.append({ episodeId: "mixed-episode", workId: "alpha", type: "action-completed", payload: { workId: "alpha" } });
    store.append({ episodeId: "mixed-episode", workId: "beta", type: "action-completed", payload: { workId: "beta" } });

    expect(store.deleteForWork("alpha")).toEqual({ deletedEpisodes: 0, deletedEvents: 1 });
    expect(store.requireEpisode("mixed-episode").workId).toBe("beta");
    expect(store.listEvents("mixed-episode").map((event) => event.workId)).toEqual(["beta"]);
  });

  it("preserves foreign work events in a work-owned episode and clears its deleted binding", async () => {
    const store = await createStore();
    store.create(episode("shared-episode", "alpha"));
    store.append({ episodeId: "shared-episode", workId: "alpha", type: "action-completed", payload: {} });
    store.append({ episodeId: "shared-episode", workId: "beta", type: "action-completed", payload: { workId: "beta" } });

    expect(store.deleteForWork("alpha")).toEqual({ deletedEpisodes: 0, deletedEvents: 1 });
    expect(store.requireEpisode("shared-episode").workId).toBeNull();
    expect(store.listEvents("shared-episode").map((event) => event.workId)).toEqual(["beta"]);
  });

  it("uses an exact uploaded path as optional ownership evidence", async () => {
    const store = await createStore();
    store.create(episode("upload-episode", null));
    store.append({ episodeId: "upload-episode", workId: null, type: "action-started", payload: { parameters: { briefPath: ".inkos/uploads/session-a/brief.md" } } });
    store.create(episode("other-upload-episode", null));
    store.append({ episodeId: "other-upload-episode", workId: null, type: "action-started", payload: { parameters: { briefPath: ".inkos/uploads/session-a/brief.md.backup" } } });

    expect(store.deleteForWork("alpha", { uploadedPaths: [".inkos/uploads/session-a/brief.md"] }))
      .toEqual({ deletedEpisodes: 1, deletedEvents: 1 });
    expect(() => store.requireEpisode("upload-episode")).toThrow();
    expect(store.requireEpisode("other-upload-episode").workId).toBeNull();
    expect(store.listEvents("other-upload-episode")).toHaveLength(1);
  });

  it("recovers a stale running shared episode while preserving foreign events and unrelated running episodes", async () => {
    const store = await createStore();
    store.create(episode("shared-episode", "alpha", "running"));
    store.append({ episodeId: "shared-episode", workId: "alpha", type: "action-completed", payload: {} });
    store.append({ episodeId: "shared-episode", workId: "beta", type: "action-completed", payload: { workId: "beta" } });
    store.create(episode("unrelated-episode", "beta", "running"));
    store.append({ episodeId: "unrelated-episode", workId: "beta", type: "action-completed", payload: {} });

    const db = new DatabaseSync(join(roots[roots.length - 1], ".inkos", "harness.sqlite"));
    db.prepare("UPDATE creative_episodes SET owner_pid = NULL WHERE episode_id = ?").run("shared-episode");
    db.close();

    expect(store.deleteForWork("alpha")).toEqual({ deletedEpisodes: 0, deletedEvents: 1 });
    expect(store.requireEpisode("shared-episode")).toMatchObject({ status: "failed", workId: null });
    expect(store.listEvents("shared-episode").map((event) => event.workId)).toEqual(["beta", null]);
    expect(store.listEvents("shared-episode").at(-1)).toMatchObject({
      type: "episode-failed",
      workId: null,
      payload: { reason: "episode-owner-exited" },
    });
    expect(store.requireEpisode("unrelated-episode").status).toBe("running");
    expect(store.listEvents("unrelated-episode")).toHaveLength(1);
  });

  it("refuses to delete a running work episode without changing it", async () => {
    const store = await createStore();
    store.create(episode("active-episode", "alpha", "running"));
    store.append({ episodeId: "active-episode", workId: "alpha", type: "action-started", payload: { parameters: { workId: "alpha" } } });

    let failure: unknown;
    try {
      store.deleteForWork("alpha");
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "WORK_EPISODE_ACTIVE" });
    expect(store.requireEpisode("active-episode").status).toBe("running");
    expect(store.listEvents("active-episode")).toHaveLength(1);
  });
});
