import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertSafeBookId } from "../utils/book-id.js";

type Journal = { identity: string; request: string; results: Record<string, unknown> };
type Session = {
  closed?: boolean; path: string; previous?: Journal; active?: Journal;
  seen: Map<string, number>; writes: Promise<void>;
};
const sessions = new AsyncLocalStorage<Session>();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function withChapterSteps<T>(root: string, book: string, chapter: number, run: () => Promise<T>) {
  const path = join(root, ".inkos", "chapter-steps", assertSafeBookId(book), chapter + ".json");
  const session: Session = { path, seen: new Map(), writes: Promise.resolve() };
  try {
    const data = JSON.parse(await readFile(path, "utf8"));
    if (typeof data?.request === "string" && data.results && typeof data.identity === "string") session.previous = data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  let result: T;
  try {
    result = await sessions.run(session, run);
  } catch (error) {
    // A rejected model answer must not become a permanent replay loop.
    const code = (error as { code?: string })?.code;
    if (session.active && typeof code === "string" && /^(CHAPTER_|WORKER_RESULT_|INVALID_)/.test(code)) {
      session.closed = true;
      await session.writes;
      await rm(path, { force: true });
    }
    throw error;
  } finally {
    // A parallel reader may still finish after its sibling failed.
    session.closed = true;
    await session.writes;
  }
  // A cleanup failure cannot undo a chapter already published.
  await rm(path, { force: true }).catch(() => undefined);
  return result;
}

export function previousChapterRequest() {
  return sessions.getStore()?.previous?.request;
}

export async function beginChapterSteps(source: unknown, request: string, restart: boolean) {
  const session = sessions.getStore();
  if (!session) return;
  const identity = digest([1, source, request]);
  if (restart || session.previous?.identity !== identity) {
    session.previous = undefined;
    await rm(session.path, { force: true });
  }
  session.active = { identity, request, results: { ...session.previous?.results } };
}

// Only replay prior attempts. Repeated identical calls within a run can be intentional.
export async function chapterStep<T>(input: unknown, run: () => Promise<T>, restore?: (value: T) => Promise<T>): Promise<T> {
  const session = sessions.getStore();
  if (!session?.active) return run();
  const hash = digest(input);
  const occurrence = session.seen.get(hash) ?? 0;
  session.seen.set(hash, occurrence + 1);
  const key = hash + "-" + occurrence;
  const previous = session.previous?.results[key];
  if (previous !== undefined) return restore ? restore(previous as T) : previous as T;
  const result = await run();
  if (session.closed) return result;
  session.active.results[key] = structuredClone(result);
  session.writes = session.writes.then(async () => {
    await mkdir(dirname(session.path), { recursive: true });
    const temporary = session.path + ".tmp";
    await writeFile(temporary, JSON.stringify(session.active), "utf8");
    await rename(temporary, session.path);
  });
  await session.writes;
  return result;
}

export async function retryChapterModel<T>(
  signal: AbortSignal | undefined, run: () => Promise<T>, retryInvalidArguments?: () => Promise<T>,
) {
  try {
    return await run();
  } catch (error) {
    const session = sessions.getStore();
    if (!session?.active || session.closed || signal?.aborted) throw error;
    const code = (error as { code?: string })?.code;
    if (code === "MODEL_TOOL_ARGUMENTS_INVALID" && retryInvalidArguments) return retryInvalidArguments();
    if (code !== "MODEL_EMPTY_RESPONSE" && code !== "MODEL_UPSTREAM_ERROR") throw error;
    await delay(1500, undefined, { signal });
    if (session.closed) throw error;
    return run();
  }
}
