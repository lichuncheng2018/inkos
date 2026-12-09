import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  HARNESS_VERSION,
  CreativeEpisodeEventSchema,
  CreativeEpisodeSchema,
  EpisodeStatusSchema,
  HarnessIdSchema,
  WorkResourceIdSchema,
  type CreativeEpisode,
  type CreativeEpisodeEvent,
  type EpisodeStatus,
} from "./contracts.js";
import { toPosixPath } from "../utils/posix-path.js";

function isLiveProcess(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code !== "EPERM" || process.platform !== "win32") return true;
    return tasklistReportsPid(pid);
  }
}

/**
 * On Windows `process.kill(pid, 0)` can raise EPERM for a pid that no longer
 * exists, so a stale owner would look alive forever. Ask tasklist, filtered by
 * pid, and treat any quoted CSV record as a live pid; localized "no tasks" text
 * is unquoted. Anything ambiguous stays alive.
 */
function tasklistReportsPid(pid: number): boolean {
  const result = spawnSync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 3000,
  });
  if (result.error || result.status !== 0) return true;
  const output = result.stdout;
  if (typeof output !== "string" || output.trim() === "") return true;
  // The filter is exact, so a successful run yields either one quoted CSV record
  // for this pid or unquoted localized "no tasks" text. A quoted record is always
  // treated as a live pid: a comma inside the image name would otherwise shift the
  // fields and make a running owner look dead.
  return output.split(/\r?\n/).some((line) => line.trimStart().startsWith('"'));
}

export class CreativeEpisodeStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.initializeSchema();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const columns = this.db.prepare("PRAGMA table_info(creative_episodes)").all();
      if (!columns.some((column) => column.name === "owner_pid")) this.db.exec("ALTER TABLE creative_episodes ADD COLUMN owner_pid INTEGER");
      this.db.exec("CREATE INDEX IF NOT EXISTS creative_episode_event_work ON creative_episode_events(work_id, episode_id)");
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  create(input: CreativeEpisode): CreativeEpisode {
    const episode = CreativeEpisodeSchema.parse(input);
    this.db.prepare(`
      INSERT INTO creative_episodes (
        episode_id, work_id, profile_id, status, started_at, completed_at, owner_pid
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      episode.id,
      episode.workId,
      episode.profileId,
      episode.status,
      episode.startedAt,
      episode.completedAt,
      process.pid,
    );
    return episode;
  }

  append(
    input: Omit<CreativeEpisodeEvent, "version" | "seq" | "timestamp">,
    timestamp = new Date().toISOString(),
  ): CreativeEpisodeEvent {
    const episodeId = HarnessIdSchema.parse(input.episodeId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const episode = this.db.prepare(
        "SELECT episode_id FROM creative_episodes WHERE episode_id = ?",
      ).get(episodeId);
      if (!episode) throw new Error(`Unknown creative episode: ${episodeId}`);
      const row = this.db.prepare(
        "SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM creative_episode_events WHERE episode_id = ?",
      ).get(episodeId) as unknown as { readonly seq: number };
      const event = CreativeEpisodeEventSchema.parse({
        version: HARNESS_VERSION,
        ...input,
        episodeId,
        seq: row.seq,
        timestamp,
      });
      this.db.prepare(`
        INSERT INTO creative_episode_events (
          episode_id, seq, timestamp, type, work_id,
          capability_id, action_id, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        event.episodeId,
        event.seq,
        event.timestamp,
        event.type,
        event.workId,
        event.capabilityId ?? null,
        event.actionId ?? null,
        JSON.stringify(event.payload),
      );
      this.db.exec("COMMIT");
      return event;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  finish(
    episodeId: string,
    status: Exclude<EpisodeStatus, "running">,
    completedAt = new Date().toISOString(),
  ): CreativeEpisode {
    const id = HarnessIdSchema.parse(episodeId);
    EpisodeStatusSchema.parse(status);
    const result = this.db.prepare(`
      UPDATE creative_episodes
      SET status = ?, completed_at = ?
      WHERE episode_id = ? AND status = 'running'
    `).run(status, completedAt, id);
    if (Number(result.changes) !== 1) {
      throw new Error(`Creative episode is missing or already terminal: ${id}`);
    }
    return this.requireEpisode(id);
  }

  getEpisode(episodeId: string): CreativeEpisode | undefined {
    const id = HarnessIdSchema.parse(episodeId);
    const row = this.db.prepare(`
      SELECT episode_id AS id, work_id AS workId, profile_id AS profileId,
             status, started_at AS startedAt, completed_at AS completedAt
      FROM creative_episodes
      WHERE episode_id = ?
    `).get(id) as unknown as Record<string, unknown> | undefined;
    return row ? CreativeEpisodeSchema.parse({ version: HARNESS_VERSION, ...row }) : undefined;
  }

  requireEpisode(episodeId: string): CreativeEpisode {
    const episode = this.getEpisode(episodeId);
    if (!episode) throw new Error(`Unknown creative episode: ${episodeId}`);
    return episode;
  }

  bindWork(
    episodeId: string,
    workId: string,
    timestamp = new Date().toISOString(),
  ): CreativeEpisode {
    const id = HarnessIdSchema.parse(episodeId);
    const boundWorkId = WorkResourceIdSchema.parse(workId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare(`
        SELECT work_id AS workId, status
        FROM creative_episodes
        WHERE episode_id = ?
      `).get(id) as unknown as { readonly workId: string | null; readonly status: EpisodeStatus } | undefined;
      if (!row) throw new Error(`Unknown creative episode: ${id}`);
      if (row.workId !== null && row.workId !== boundWorkId) {
        throw new Error(`Creative episode "${id}" is already bound to Work "${row.workId}"`);
      }
      if (row.workId === boundWorkId) {
        this.db.exec("COMMIT");
        return this.requireEpisode(id);
      }
      if (row.status !== "running") {
        throw new Error(`Cannot bind terminal creative episode: ${id}`);
      }

      const seqRow = this.db.prepare(
        "SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM creative_episode_events WHERE episode_id = ?",
      ).get(id) as unknown as { readonly seq: number };
      const event = CreativeEpisodeEventSchema.parse({
        version: HARNESS_VERSION,
        episodeId: id,
        seq: seqRow.seq,
        timestamp,
        type: "episode-work-bound",
        workId: boundWorkId,
        payload: {},
      });
      this.db.prepare(`
        UPDATE creative_episodes
        SET work_id = ?
        WHERE episode_id = ? AND work_id IS NULL AND status = 'running'
      `).run(boundWorkId, id);
      this.db.prepare(`
        INSERT INTO creative_episode_events (
          episode_id, seq, timestamp, type, work_id,
          capability_id, action_id, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        event.episodeId,
        event.seq,
        event.timestamp,
        event.type,
        event.workId,
        null,
        null,
        JSON.stringify(event.payload),
      );
      this.db.exec("COMMIT");
      return this.requireEpisode(id);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listEpisodes(options: {
    readonly workId?: string;
    readonly profileId?: string;
    readonly status?: EpisodeStatus;
    readonly limit?: number;
  } = {}): CreativeEpisode[] {
    const workId = options.workId === undefined ? null : WorkResourceIdSchema.parse(options.workId);
    const profileId = options.profileId === undefined ? null : HarnessIdSchema.parse(options.profileId);
    const status = options.status === undefined ? null : EpisodeStatusSchema.parse(options.status);
    const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
    const rows = this.db.prepare(`
      SELECT episode_id AS id, work_id AS workId, profile_id AS profileId,
             status, started_at AS startedAt, completed_at AS completedAt
      FROM creative_episodes
      WHERE (? IS NULL OR work_id = ? OR EXISTS (
        SELECT 1 FROM creative_episode_events e WHERE e.episode_id=creative_episodes.episode_id
          AND (e.work_id=? OR (e.type='action-started' AND (
            json_extract(e.payload_json,'$.parameters.workId')=?
            OR json_extract(e.payload_json,'$.parameters.projectId')=?
            OR json_extract(e.payload_json,'$.parameters.bookId')=?
          )))
      ))
        AND (? IS NULL OR profile_id = ?)
        AND (? IS NULL OR status = ?)
      ORDER BY started_at DESC, episode_id DESC
      LIMIT ?
    `).all(workId, workId, workId, workId, workId, workId, profileId, profileId, status, status, limit) as unknown as ReadonlyArray<Record<string, unknown>>;
    return rows.map((row) => CreativeEpisodeSchema.parse({ version: HARNESS_VERSION, ...row }));
  }

  /** Remove one Work's durable creation history while preserving mixed episodes. */
  deleteForWork(
    workIdInput: string,
    attribution: { readonly uploadedPaths?: ReadonlyArray<string> } = {},
  ): { readonly deletedEpisodes: number; readonly deletedEvents: number } {
    const workId = WorkResourceIdSchema.parse(workIdInput);
    const uploadedPaths = new Set((attribution.uploadedPaths ?? []).map(toPosixPath));
    const uploadPredicates = [...uploadedPaths].map(() => "instr(e.payload_json, ?) > 0");
    const matches = [
      "episode.work_id = ?",
      "e.work_id = ?",
      "(e.type = 'action-started' AND ("
        + "json_extract(e.payload_json, '$.parameters.workId') = ? "
        + "OR json_extract(e.payload_json, '$.parameters.projectId') = ? "
        + "OR json_extract(e.payload_json, '$.parameters.bookId') = ?))",
      ...uploadPredicates,
    ].join(" OR ");

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const episodes = this.db.prepare(`
        SELECT DISTINCT episode.episode_id AS id, episode.work_id AS workId, episode.status,
               episode.owner_pid AS ownerPid
        FROM creative_episodes episode
        LEFT JOIN creative_episode_events e ON e.episode_id = episode.episode_id
        WHERE ${matches}
      `).all(workId, workId, workId, workId, workId, ...uploadedPaths) as unknown as ReadonlyArray<{
        readonly id: string;
        readonly workId: string | null;
        readonly status: EpisodeStatus;
        readonly ownerPid: number | null;
      }>;

      const affected = episodes.map((episode) => {
        const events = this.listEvents(episode.id);
        const ownedEvents = events.filter((event) => eventBelongsToWork(
          event,
          workId,
          episode.workId,
          uploadedPaths,
        ));
        const hasForeignEvents = events.some((event) => eventHasForeignWork(event, workId));
        const concernsWork = episode.workId === workId || ownedEvents.length > 0;
        return { ...episode, events, ownedEvents, hasForeignEvents, concernsWork };
      });

      const active = affected.find((episode) => episode.status === "running"
        && episode.concernsWork
        && episode.ownerPid
        && isLiveProcess(episode.ownerPid));
      if (active) {
        throw Object.assign(new Error(`Work "${workId}" has an active creative episode: ${active.id}`), {
          code: "WORK_EPISODE_ACTIVE",
          workId,
          episodeId: active.id,
        });
      }

      let deletedEpisodes = 0;
      let deletedEvents = 0;
      const deleteEvent = this.db.prepare(
        "DELETE FROM creative_episode_events WHERE episode_id = ? AND seq = ?",
      );
      const deleteEpisode = this.db.prepare("DELETE FROM creative_episodes WHERE episode_id = ?");
      const clearWorkBinding = this.db.prepare(
        "UPDATE creative_episodes SET work_id = NULL WHERE episode_id = ? AND work_id = ?",
      );

      for (const episode of affected) {
        const preserveForeignEpisode = (episode.workId !== null && episode.workId !== workId)
          || episode.hasForeignEvents;
        if (episode.workId === workId && !preserveForeignEpisode) {
          deleteEpisode.run(episode.id);
          deletedEpisodes++;
          deletedEvents += episode.events.length;
          continue;
        }

        for (const event of episode.ownedEvents) {
          deleteEvent.run(event.episodeId, event.seq);
          deletedEvents++;
        }

        let retainedWorkId = episode.workId;
        if (episode.workId === workId && preserveForeignEpisode) {
          clearWorkBinding.run(episode.id, workId);
          retainedWorkId = null;
        } else if (episode.workId === null && episode.events.length > 0
          && episode.ownedEvents.length === episode.events.length) {
          deleteEpisode.run(episode.id);
          deletedEpisodes++;
          continue;
        }

        // The preflight above already rejected every running episode with a live
        // owner, so a running episode that survives here belongs to an owner that
        // is gone and needs no second liveness probe.
        if (episode.status === "running" && episode.concernsWork) {
          this.recoverEpisode(episode.id, retainedWorkId, new Date().toISOString(), "episode-owner-exited");
        }
      }

      this.db.exec("COMMIT");
      return { deletedEpisodes, deletedEvents };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Expire the raw model text in call records written before `before`.
   *
   * A recorded prompt carries unpublished prose and private author material, so
   * how long it survives is a policy decision rather than a storage detail. Only
   * the text is removed: which agent called, under which model and configuration,
   * with which skills, and how the call ended all stay, so a pruned episode is
   * still traceable. Each removed value leaves a receipt naming the field, its
   * size and its hash, so the scope of the redaction is recorded rather than
   * silently implied by an absent field.
   *
   * Episodes still running are left alone: their records belong to work in flight.
   */
  pruneModelContext(options: {
    readonly before: string;
    readonly workId?: string;
    readonly dryRun?: boolean;
  }): { readonly scannedEvents: number; readonly prunedEvents: number; readonly prunedBytes: number } {
    const workId = options.workId === undefined ? null : WorkResourceIdSchema.parse(options.workId);
    const rows = this.db.prepare(`
      SELECT e.episode_id AS episodeId, e.seq, e.payload_json AS payloadJson
      FROM creative_episode_events e
      JOIN creative_episodes episode ON episode.episode_id = e.episode_id
      WHERE e.type IN ('model-call-started', 'model-call-completed', 'text-model-request-prepared')
        AND e.timestamp < ?
        AND episode.status <> 'running'
        AND (? IS NULL OR e.work_id = ? OR episode.work_id = ?)
      ORDER BY e.timestamp ASC
    `).all(options.before, workId, workId, workId) as unknown as ReadonlyArray<{
      readonly episodeId: string;
      readonly seq: number;
      readonly payloadJson: string;
    }>;

    let prunedEvents = 0;
    let prunedBytes = 0;
    const update = this.db.prepare(
      "UPDATE creative_episode_events SET payload_json = ? WHERE episode_id = ? AND seq = ?",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
        const redacted = redactRawModelText(payload);
        if (!redacted.changed) continue;
        prunedEvents++;
        prunedBytes += redacted.bytes;
        if (!options.dryRun) update.run(JSON.stringify(payload), row.episodeId, row.seq);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    return { scannedEvents: rows.length, prunedEvents, prunedBytes };
  }

  listEvents(
    episodeId: string,
    type?: string,
    options?: { readonly redactModelText?: boolean },
  ): CreativeEpisodeEvent[] {
    const id = HarnessIdSchema.parse(episodeId);
    const rows = this.db.prepare(`
      SELECT episode_id AS episodeId, seq, timestamp, type, work_id AS workId,
             capability_id AS capabilityId, action_id AS actionId, payload_json AS payloadJson
      FROM creative_episode_events
      WHERE episode_id = ? AND (? IS NULL OR type = ?)
      ORDER BY seq ASC
    `).all(id, type ?? null, type ?? null) as unknown as ReadonlyArray<Record<string, unknown> & { readonly payloadJson: string }>;
    return rows.map(({ payloadJson, capabilityId, actionId, ...row }) => {
      const payload = JSON.parse(payloadJson) as Record<string, unknown>;
      if (options?.redactModelText && typeof row.type === "string" && REDACTABLE_MODEL_EVENT_TYPES.has(row.type)) {
        redactRawModelText(payload);
      }
      return CreativeEpisodeEventSchema.parse({
        version: HARNESS_VERSION,
        ...row,
        ...(typeof capabilityId === "string" ? { capabilityId } : {}),
        ...(typeof actionId === "string" ? { actionId } : {}),
        payload,
      });
    });
  }

  /** Latest recorded recovery decision for one identified operation on this Work. */
  lastOperationRecovery(workId:string,capabilityId:string,actionId:string,operationId:string) {
    const row=this.db.prepare(`
      SELECT episode_id AS episodeId, seq, json_extract(payload_json,'$.code') AS failureCode,
             json_extract(payload_json,'$.recovery.parameters.resumeOperationId') AS resumeId,
             json_extract(payload_json,'$.recovery.parameters.replanOperationId') AS replanOperationId,
             json_quote(json_extract(payload_json,'$.recovery.bounds')) AS boundsJson
      FROM creative_episode_events
      WHERE work_id=? AND capability_id=? AND action_id=? AND type='action-failed'
        AND json_extract(payload_json,'$.recovery.action')=?
        AND (json_extract(payload_json,'$.recovery.parameters.resumeOperationId')=?
             OR json_extract(payload_json,'$.recovery.operationId')=?)
      ORDER BY timestamp DESC, rowid DESC LIMIT 1
    `).get(workId,capabilityId,actionId,`${capabilityId}__${actionId}`,operationId,operationId) as
      {episodeId:string;seq:number;failureCode:string|null;resumeId:string|null;replanOperationId:string|null;boundsJson:string|null}|undefined;
    if(!row)return;
    return {episodeId:row.episodeId,seq:row.seq,failureCode:row.failureCode,replanOperationId:row.replanOperationId,resumable:row.resumeId===operationId,
      bounds:row.boundsJson && !row.resumeId ? JSON.parse(row.boundsJson) as unknown : undefined};
  }

  /** Failed attempts in this episode, including the identity of each durable event. */
  actionFailureHistory(episodeId: string) {
    return {
      episodeId,
      failedActions: this.listEvents(episodeId, "action-failed").map(event => ({
        seq: event.seq,
        workId: event.workId,
        capabilityId: event.capabilityId,
        actionId: event.actionId,
        ...(typeof event.payload.actionExecutionId === "string" ? { actionExecutionId: event.payload.actionExecutionId } : {}),
        ...(typeof event.payload.code === "string" ? { code: event.payload.code } : {}),
      })),
    };
  }

  recoverInterruptedEpisodes(
    completedAt = new Date().toISOString(),
    reason = "studio-process-restarted",
  ): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare(`
        SELECT episode_id AS episodeId, work_id AS workId, owner_pid AS ownerPid
        FROM creative_episodes
        WHERE status = 'running'
        ORDER BY started_at ASC, episode_id ASC
      `).all() as unknown as ReadonlyArray<{ readonly episodeId: string; readonly workId: string | null; readonly ownerPid: number | null }>;
      let recovered = 0;
      for (const row of rows) {
        if (row.ownerPid && isLiveProcess(row.ownerPid)) continue;
        this.recoverEpisode(row.episodeId, row.workId, completedAt, reason);
        recovered++;
      }
      this.db.exec("COMMIT");
      return recovered;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private recoverEpisode(
    episodeId: string,
    workId: string | null,
    completedAt: string,
    reason: string,
  ): void {
    const seqRow = this.db.prepare(
      "SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM creative_episode_events WHERE episode_id = ?",
    ).get(episodeId) as unknown as { readonly seq: number };
    const event = CreativeEpisodeEventSchema.parse({
      version: HARNESS_VERSION,
      episodeId,
      seq: seqRow.seq,
      timestamp: completedAt,
      type: "episode-failed",
      workId,
      payload: { reason },
    });
    this.db.prepare(`
      INSERT INTO creative_episode_events (
        episode_id, seq, timestamp, type, work_id,
        capability_id, action_id, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.episodeId,
      event.seq,
      event.timestamp,
      event.type,
      event.workId,
      null,
      null,
      JSON.stringify(event.payload),
    );
    this.db.prepare(`
      UPDATE creative_episodes
      SET status = 'failed', completed_at = ?
      WHERE episode_id = ? AND status = 'running'
    `).run(completedAt, episodeId);
  }

  close(): void {
    this.db.close();
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS creative_episodes (
        episode_id TEXT PRIMARY KEY,
        work_id TEXT,
        profile_id TEXT,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS creative_episode_events (
        episode_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        work_id TEXT,
        capability_id TEXT,
        action_id TEXT,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (episode_id, seq),
        FOREIGN KEY (episode_id) REFERENCES creative_episodes(episode_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_creative_episode_events_type
        ON creative_episode_events(type);
      CREATE INDEX IF NOT EXISTS idx_creative_episodes_work
        ON creative_episodes(work_id, started_at);
    `);
  }
}

function eventBelongsToWork(
  event: CreativeEpisodeEvent,
  workId: string,
  episodeWorkId: string | null,
  uploadedPaths: ReadonlySet<string>,
): boolean {
  const owners = explicitEventWorkIds(event);
  if (owners.size > 0) return owners.size === 1 && owners.has(workId);
  if (containsUploadedPath(event.payload, uploadedPaths)) return true;
  return episodeWorkId === workId;
}

function eventHasForeignWork(event: CreativeEpisodeEvent, workId: string): boolean {
  return [...explicitEventWorkIds(event)].some((owner) => owner !== workId);
}

function explicitEventWorkIds(event: CreativeEpisodeEvent): Set<string> {
  const owners = new Set<string>();
  if (event.workId) owners.add(event.workId);
  if (event.type === "action-started") {
    const parameters = event.payload.parameters;
    if (isRecord(parameters)) {
      for (const key of ["workId", "projectId", "bookId"] as const) {
        const value = parameters[key];
        if (typeof value === "string" && value) owners.add(value);
      }
    }
  }
  return owners;
}

function containsUploadedPath(value: unknown, uploadedPaths: ReadonlySet<string>): boolean {
  if (typeof value === "string") return uploadedPaths.has(toPosixPath(value));
  if (Array.isArray(value)) return value.some((item) => containsUploadedPath(item, uploadedPaths));
  if (isRecord(value)) return Object.values(value).some((item) => containsUploadedPath(item, uploadedPaths));
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The payload fields that hold raw model text: the prompt context, and the
 * produced text inside a response or a partial output. Everything else in a call
 * record — model, configuration, agent, status, stop reason, token usage — is
 * structural and survives pruning.
 */
const RAW_MODEL_TEXT_FIELDS = ["context", "partialOutput", "requestContent"] as const;

/** Event kinds whose payload can carry raw model text. */
const REDACTABLE_MODEL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "model-call-started",
  "model-call-completed",
  "text-model-request-prepared",
]);

function redactionReceipt(value: unknown): { readonly redacted: true; readonly bytes: number; readonly sha256: string } {
  const serialized = JSON.stringify(value) ?? "null";
  return {
    redacted: true,
    bytes: Buffer.byteLength(serialized),
    sha256: createHash("sha256").update(serialized).digest("hex"),
  };
}

/** A value already replaced by a receipt keeps its original receipt; re-wrapping
 * it would report the removal twice and overwrite the size and hash that describe
 * what was actually dropped. */
function isRedactionReceipt(value: unknown): boolean {
  return isRecord(value) && value.redacted === true && value.reason === "evidence-retention-policy";
}

/**
 * Replace raw model text in place and report what was removed. A response keeps
 * its envelope — status, stop reason, usage — and loses only its content, so a
 * pruned record still says how the call ended.
 */
function redactRawModelText(payload: Record<string, unknown>): { readonly changed: boolean; readonly bytes: number } {
  let changed = false;
  let bytes = 0;
  const remove = (key: string): void => {
    if (!(key in payload) || isRedactionReceipt(payload[key])) return;
    const receipt = redactionReceipt(payload[key]);
    payload[key] = { ...receipt, reason: "evidence-retention-policy", field: key };
    bytes += receipt.bytes;
    changed = true;
  };
  for (const key of RAW_MODEL_TEXT_FIELDS) remove(key);

  if ("response" in payload) {
    const response = payload.response;
    if (isRecord(response) && "content" in response && !isRedactionReceipt(response.content)) {
      const receipt = redactionReceipt(response.content);
      payload.response = {
        ...response,
        content: { ...receipt, reason: "evidence-retention-policy", field: "response.content" },
      };
      bytes += receipt.bytes;
      changed = true;
    } else if (typeof response === "string") {
      remove("response");
    }
  }
  return { changed, bytes };
}
