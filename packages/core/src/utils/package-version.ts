import { createRequire } from "node:module";

let cached: string | undefined;

/**
 * The build that wrote a record. Prompt and agent code change between releases
 * while skill bodies are already identified by hash, so the package version is
 * what tells a later reader whether a record predates a guidance change.
 *
 * Returns undefined rather than throwing: a record without a version is still
 * worth keeping, and an unreadable package manifest must not stop production.
 */
export function corePackageVersion(): string | undefined {
  if (cached === undefined) {
    try {
      const { version } = createRequire(import.meta.url)("../../package.json") as { readonly version?: string };
      cached = typeof version === "string" ? version : "";
    } catch {
      cached = "";
    }
  }
  return cached || undefined;
}
