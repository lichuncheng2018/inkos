import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createInitialRuntimeState, createWorkManifest, saveWorkManifest, StateManager, type ChapterMeta } from "@actalk/inkos-core";

const testDir = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(testDir, "..", "..", "dist", "index.js");

describe("CLI mini-flows", () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(join(tmpdir(), "inkos-cli-flow-"));
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });

  it("initializes a project and round-trips structured configuration", async () => {
    run(["init"]);
    run(["config", "set", "llm.provider", "anthropic"]);
    const shown = JSON.parse(run(["config", "show"]));

    expect({
      provider: shown.llm.provider,
      worksDirectory: (await stat(join(projectDir, "works"))).isDirectory(),
      nodeVersion: (await readFile(join(projectDir, ".node-version"), "utf-8")).trim(),
    }).toEqual({
      provider: "anthropic",
      worksDirectory: true,
      nodeVersion: "22",
    });
  });

  it("lists and inspects canonical Works through one surface", async () => {
    run(["init"]);
    await saveWorkManifest(projectDir, createWorkManifest({
      id: "cli-script",
      title: "CLI Script",
      profileId: "script",
      language: "en",
    }));

    const listed = JSON.parse(run(["work", "list", "--json"])) as {
      works: Array<{ id: string; profileId: string }>;
    };
    const shown = JSON.parse(run(["work", "show", "cli-script", "--json"])) as {
      work: { id: string; profileId: string };
      episodes: unknown[];
    };

    expect({
      listed: listed.works.map((work) => [work.id, work.profileId]),
      shown: [shown.work.id, shown.work.profileId],
      episodeCount: shown.episodes.length,
    }).toEqual({
      listed: [["cli-script", "script"]],
      shown: ["cli-script", "script"],
      episodeCount: 0,
    });
  });

  it("keeps both chapters when a new latest chapter appears during deletion confirmation", async () => {
    const bookId = "confirmation-race";
    const state = new StateManager(projectDir);
    const bookDir = state.bookDir(bookId);
    const now = "2026-12-03T00:00:00.000Z";
    await state.saveBookConfig(bookId, {
      id: bookId, title: "Confirmation Race", genre: "general", platform: "other", status: "active",
      targetChapters: 10, chapterWordCount: 1000, language: "en", createdAt: now, updatedAt: now,
    });
    await createInitialRuntimeState({ bookDir, language: "en" });
    await state.snapshotState(bookId, 1);
    const chapters: ChapterMeta[] = ["First", "Second"].map((title, index) => ({
      number: index + 1, title, wordCount: 1, createdAt: now, updatedAt: now, observations: [], provenance: "generated",
    }));
    await state.saveChapterIndex(bookId, chapters.slice(0, 1));
    const chapterDir = join(bookDir, "chapters");
    await writeFile(join(chapterDir, "0001_first.md"), "First.");

    const child = spawn(process.execPath, [cliEntry, "chapter", "delete", bookId, "--json"], {
      cwd: projectDir,
      timeout: 15_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("INKOS_"))),
        HOME: projectDir,
      },
    });
    const closed = once(child, "close");
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    let output = "";
    let answered = false;
    try {
      for await (const chunk of child.stdout) {
        output += chunk;
        if (!answered && output.includes("(y/N) ")) {
          expect(output).toContain("chapter 1 First?");
          await writeFile(join(chapterDir, "0002_second.md"), "Second.");
          await state.saveChapterIndex(bookId, chapters);
          child.stdin.end("y\n");
          answered = true;
        }
      }
      expect((await closed)[0]).toBe(1);
      expect(answered).toBe(true);
      expect(output).toContain("Only the latest chapter (2) can be deleted, but chapter 1 was requested.");
      await expect(state.loadChapterIndex(bookId)).resolves.toEqual(chapters);
      await expect(readFile(join(chapterDir, "0002_second.md"), "utf8")).resolves.toBe("Second.");
    } finally {
      child.kill();
    }
  });

  function run(args: string[]): string {
    return execFileSync("node", [cliEntry, ...args], {
      cwd: projectDir,
      encoding: "utf-8",
      timeout: 15_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("INKOS_"))),
        HOME: projectDir,
      },
    });
  }
});
