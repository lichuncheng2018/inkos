import { Command } from "commander";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  CreativeEpisodeStore,
  EVIDENCE_RETENTION_ENV,
  evidenceRetentionCutoff,
  evidenceRetentionPolicy,
} from "@actalk/inkos-core";
import { findProjectRoot, log, logError } from "../utils.js";

/**
 * Raw model text — the prompt a worker received and the prose it produced — is the
 * most sensitive thing the event log keeps, and also the thing that makes a
 * chapter's quality traceable. This command expires it on an explicit window
 * while leaving the structural record intact, and `--dry-run` reports what would
 * go without touching the log.
 */
export const evidenceCommand = new Command("evidence")
  .description("Inspect and prune the creative event log's raw model context")
  .addCommand(
    new Command("prune")
      .description("Expire raw model prompts and responses older than the retention window")
      .option("--days <days>", "Retention window in days (defaults to $" + EVIDENCE_RETENTION_ENV + ")")
      .option("--work <work-id>", "Only prune records belonging to this Work")
      .option("--dry-run", "Report what would be removed without removing it")
      .option("--json", "Output JSON")
      .action(async (opts) => {
        try {
          const root = findProjectRoot();
          const days = opts.days === undefined ? evidenceRetentionPolicy().rawContextDays : Number(opts.days);
          if (days === null || !Number.isFinite(days) || days <= 0) {
            logError(
              `No retention window. Pass --days <n>, or set ${EVIDENCE_RETENTION_ENV} to a positive number of days.`,
            );
            process.exit(1);
          }
          const before = evidenceRetentionCutoff({ rawContextDays: days });
          if (!before) {
            logError("Could not resolve a retention cutoff.");
            process.exit(1);
          }
          const database = join(root, ".inkos", "harness.sqlite");
          if (!existsSync(database)) {
            logError(`No creative event log at ${database}.`);
            process.exit(1);
          }
          const store = new CreativeEpisodeStore(database);
          try {
            const result = store.pruneModelContext({
              before,
              ...(opts.work ? { workId: opts.work } : {}),
              ...(opts.dryRun ? { dryRun: true } : {}),
            });
            if (opts.json) {
              log(JSON.stringify({ before, days, dryRun: Boolean(opts.dryRun), ...result }, null, 2));
              return;
            }
            log(`${opts.dryRun ? "Would prune" : "Pruned"} raw model text older than ${before} (${days} days).`);
            log(`  Call records scanned: ${result.scannedEvents}`);
            log(`  Call records ${opts.dryRun ? "affected" : "redacted"}: ${result.prunedEvents}`);
            log(`  Raw text ${opts.dryRun ? "to remove" : "removed"}: ${result.prunedBytes.toLocaleString()} bytes`);
            if (!opts.dryRun && result.prunedBytes > 0) {
              log("  The database file does not shrink on its own; run VACUUM on .inkos/harness.sqlite to reclaim space.");
            }
          } finally {
            store.close();
          }
        } catch (e) {
          logError(`Evidence prune failed: ${e}`);
          process.exit(1);
        }
      }),
  );
