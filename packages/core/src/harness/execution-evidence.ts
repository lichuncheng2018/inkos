import type {WorkProfile, WorkManifest} from "./contracts.js";
import { AsyncLocalStorage } from "node:async_hooks";

export type ExecutionEvidenceSink = (type: string, payload: Record<string, unknown>) => void;
type EvidenceReader = (type: string) => readonly Record<string, unknown>[];
const storage = new AsyncLocalStorage<{sink: ExecutionEvidenceSink; read?: EvidenceReader; profile?: WorkProfile; work?: WorkManifest | null; baselineWork?: WorkManifest | null; authorRequest?: string}>();
export function withExecutionEvidence<T>(sink: ExecutionEvidenceSink, task: () => T, profile?: WorkProfile, work?: WorkManifest | null, authorRequest?: string, baselineWork?: WorkManifest | null, read?: EvidenceReader): T {
  const parent = storage.getStore();
  const selectedWork = work === undefined ? parent?.work : work;
  return storage.run({sink, read: read ?? parent?.read, profile: profile ?? parent?.profile, work: selectedWork,
    baselineWork: baselineWork === undefined ? parent?.baselineWork === undefined ? selectedWork : parent.baselineWork : baselineWork,
    authorRequest: authorRequest === undefined ? parent?.authorRequest : authorRequest}, task);
}
export function recordExecutionEvidence(type: string, payload: Record<string, unknown>): void {
  storage.getStore()?.sink(type, payload);
}

const workerStorage = new AsyncLocalStorage<string>();

/**
 * Bind the worker that owns every model call made inside `task`.
 *
 * `trace.agentRole` only says "subagent", and `skills-applied` / `context-compiled`
 * carry `worker` but are not emitted between the consecutive calls of one review
 * pass, so a recorded call could not be attributed to the planner, the writer, the
 * reviser or the auditor. The name is bound once per worker turn and read by the
 * call record, which keeps attribution exact without repeating it on every event.
 */
export function withWorkerAgent<T>(worker: string, task: () => T): T {
  return workerStorage.run(worker, task);
}

export function currentWorkerAgent(): string | undefined {
  return workerStorage.getStore();
}

/** The replacement is an unpublished draft. Keep the author request and logs,
 * but do not bind automatic edits on it to the superseded manuscript's ranges. */
export function withChapterDraftEvidence<T>(task: () => T): T {
  const context = storage.getStore();
  return context ? storage.run({ ...context, baselineWork: null }, task) : task();
}

/** A step the host starts on its own, such as the repair after an automatic review, is not
 * what the author asked for. Keep the episode's logs and Work, but do not hand that step the
 * author's request ("写下一章") as the target it must carry out. */
export function withoutExecutionAuthorRequest<T>(task: () => T): T {
  const context = storage.getStore();
  return context?.authorRequest === undefined ? task() : storage.run({ ...context, authorRequest: undefined }, task);
}

export function currentExecutionProfile(): WorkProfile | undefined { return storage.getStore()?.profile; }
export function currentExecutionWork(): WorkManifest | null { return storage.getStore()?.work ?? null; }
/** The current user's request, independent of an agent's task paraphrase. */
export function currentExecutionAuthorRequest(): string | undefined { return storage.getStore()?.authorRequest; }
/** The episode's initial Work snapshot remains stable while actions update current work. */
export function currentExecutionBaselineWork(): WorkManifest | null | undefined { return storage.getStore()?.baselineWork; }
export function updateExecutionWork(work: WorkManifest): void { const context=storage.getStore();if(context)context.work=work; }

/** Read only matching records from the currently bound episode. */
export function executionRecords(type: string): readonly Record<string, unknown>[] | undefined {
  return storage.getStore()?.read?.(type);
}
