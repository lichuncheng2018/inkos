import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CreativeEpisodeStore } from "../harness/episode-store.js";
import { listWorkManifests, loadWorkManifest, workDirectory } from "../harness/work-store.js";
import { deleteBookSession, listBookSessions } from "../interaction/book-session-store.js";
import { queuePhoneBookRemoval } from "../publish/phone-sync.js";
import { assertSafeBookId } from "../utils/book-id.js";
import { StateManager } from "./manager.js";

interface DeleteBookOptions {
  readonly prepareSessions?: (sessionIds: readonly string[]) => Promise<void>;
  readonly deleteSessionState?: (sessionId: string) => Promise<void>;
  readonly logWarn?: (message: string) => void;
}

function ifMissing(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}

function referencesUpload(intent: string, path: string): boolean {
  for (let index = intent.indexOf(path); index !== -1; index = intent.indexOf(path, index + path.length)) {
    const suffix = intent.slice(index + path.length);
    if (!/^(?:[\p{L}\p{M}\p{N}_/-]|\.[\p{L}\p{M}\p{N}._/-])/u.test(suffix)) return true;
  }
  return false;
}

async function findOwnedUploads(projectRoot: string, bookId: string, sessionIds: readonly string[], intent: unknown) {
  const uploadsDir = join(projectRoot, ".inkos", "uploads");
  const claimedScopes = new Set(sessionIds);
  const referencedScopes = new Set(typeof intent === "string"
    ? [...intent.matchAll(/\.inkos\/uploads\/([\w-]+)\//gu)].map(match => match[1]!)
    : []);
  const ownedPaths: string[] = [];
  if (!claimedScopes.size && !referencedScopes.size) return ownedPaths;

  const works = await listWorkManifests(projectRoot);
  const otherIntents = works.flatMap(work => work.id !== bookId && typeof work.metadata.intent === "string" ? [work.metadata.intent] : []);
  for (const scope of new Set([...claimedScopes, ...referencedScopes])) {
    if (!/^[\w-]+$/u.test(scope)) continue;
    const directory = join(uploadsDir, scope);
    const stat = await lstat(directory).catch(ifMissing);
    if (!stat?.isDirectory()) continue;
    for (const file of await readdir(directory, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const path = `.inkos/uploads/${scope}/${file.name}`;
      const claimed = claimedScopes.has(scope) || (typeof intent === "string" && referencesUpload(intent, path));
      if (claimed && !otherIntents.some(other => referencesUpload(other, path))) ownedPaths.push(path);
    }
  }
  return ownedPaths;
}

/** Permanently remove a long-form Work and its owned project records. */
export async function deleteBook(projectRoot: string, bookId: string, options: DeleteBookOptions = {}): Promise<void> {
  assertSafeBookId(bookId);
  const directory = workDirectory(projectRoot, bookId);
  const state = new StateManager(projectRoot);
  const stat = await lstat(directory).catch(ifMissing);
  if (stat && !stat.isDirectory()) throw new Error(`Invalid book directory: ${bookId}`);
  const manifest = stat ? await loadWorkManifest(projectRoot, bookId).catch(ifMissing) : undefined;
  if (manifest && manifest.profileId !== "longform-novel" && !await state.isCompleteBookDirectory(state.bookDir(bookId))) {
    throw new Error(`Work "${bookId}" is not a long-form book.`);
  }

  const release = stat ? await state.acquireBookLock(bookId) : undefined;
  try {
    const sessions = await listBookSessions(projectRoot, bookId, { matchWork: true });
    const sessionIds = sessions.map(session => session.sessionId);
    const uploads = await findOwnedUploads(projectRoot, bookId, sessionIds, manifest?.metadata.intent);
    await options.prepareSessions?.(sessionIds);

    const dbPath = join(projectRoot, ".inkos", "harness.sqlite");
    if (await lstat(dbPath).catch(ifMissing)) {
      const episodes = new CreativeEpisodeStore(dbPath);
      try { episodes.deleteForWork(bookId, { uploadedPaths: uploads }); }
      finally { episodes.close(); }
    }

    for (const path of uploads) await rm(join(projectRoot, path), { force: true });
    for (const folder of new Set(uploads.map(path => dirname(join(projectRoot, path))))) {
      await rmdir(folder).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") ifMissing(error);
      });
    }
    for (const sessionId of sessionIds) {
      if (options.deleteSessionState) {
        await options.deleteSessionState(sessionId);
      } else {
        const filename = `${encodeURIComponent(sessionId)}.json`;
        for (const folder of ["chat-requests", "tasks"]) {
          await rm(join(projectRoot, ".inkos", folder, filename), { force: true });
        }
      }
      await deleteBookSession(projectRoot, sessionId);
    }
    for (const folder of ["backups", "chapter-revision-candidates", "author-text-permissions"]) {
      await rm(join(projectRoot, ".inkos", folder, bookId), { recursive: true, force: true });
    }
    await queuePhoneBookRemoval({ projectRoot, state, bookId, logWarn: options.logWarn });
    await rm(directory, { recursive: true, force: true });
  } finally {
    await release?.();
  }
}
