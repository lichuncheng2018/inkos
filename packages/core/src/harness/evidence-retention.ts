/**
 * How long the raw model context stays on disk.
 *
 * A recorded prompt holds unpublished prose, private author notes and the full
 * guidance the model was given; a recorded response holds the draft itself. The
 * event log keeps those so a chapter's quality can be traced back to the exact
 * call that produced it, which means the log is also the most sensitive file in
 * the project. It stays under the project's own `.inkos` directory and is never
 * uploaded, and this policy bounds how long the raw text survives there.
 *
 * Unset means keep everything, which is the behaviour before this policy existed.
 * Setting `INKOS_EVIDENCE_RETENTION_DAYS` to a positive integer expires raw model
 * text older than that many days; the structural record — which agent, which
 * model and configuration, which skills, status, token usage — is kept either way.
 */

export const EVIDENCE_RETENTION_ENV = "INKOS_EVIDENCE_RETENTION_DAYS";

export interface EvidenceRetentionPolicy {
  /** Days raw model text is kept, or null when nothing expires. */
  readonly rawContextDays: number | null;
}

export function evidenceRetentionPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): EvidenceRetentionPolicy {
  const raw = env[EVIDENCE_RETENTION_ENV]?.trim();
  if (!raw) return { rawContextDays: null };
  const days = Number(raw);
  if (!Number.isFinite(days) || days <= 0) return { rawContextDays: null };
  return { rawContextDays: days };
}

/** The ISO cutoff before which raw model text has expired, or undefined when nothing has. */
export function evidenceRetentionCutoff(
  policy: EvidenceRetentionPolicy,
  now: Date = new Date(),
): string | undefined {
  if (policy.rawContextDays === null) return undefined;
  return new Date(now.getTime() - policy.rawContextDays * 86_400_000).toISOString();
}
