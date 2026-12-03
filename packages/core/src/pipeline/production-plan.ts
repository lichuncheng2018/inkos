import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { RuntimeStateSnapshot } from "../state/state-reducer.js";
import type { ContextPackage } from "../models/input-governance.js";
import { chapterReviewContentHash } from "../utils/chapter-review-hash.js";

const planSchema = z.object({
  contentHash: z.string(),
  origin: z.literal("model-proposal").optional(),
  dramaticTurn: z.object({ pressure: z.string(), choice: z.string(), consequence: z.string(), nextQuestion: z.string() }).strict().optional(),
  stateHash: z.string().optional(),
  completed: z.array(z.object({ event: z.string(), quote: z.string(), storyTime: z.string().optional() }).strict()),
  nextChapter: z.string(),
  remainingStage: z.string(),
  concludesWork: z.boolean().optional(),
  hookUpdates: z.array(z.object({ hookId: z.string(), expectedPayoff: z.string() }).strict()).optional(),
}).strict();

export type ProductionPlan = z.infer<typeof planSchema>;

export function productionPlanPath(chapter: number): string {
  return join("story", "snapshots", String(chapter), "production_plan.json");
}

export function productionStateHash(state: RuntimeStateSnapshot): string {
  return createHash("sha256").update(JSON.stringify([state.currentState, state.hooks, state.chapterSummaries])).digest("hex");
}

export async function readProductionPlan(bookDir: string, chapter: number, state: RuntimeStateSnapshot): Promise<ContextPackage["selectedContext"][number] | undefined> {
  if (chapter < 1) return undefined;
  const relativePath = productionPlanPath(chapter);
  let raw: string;
  try {
    raw = await readFile(join(bookDir, relativePath), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const plan = planSchema.parse(JSON.parse(raw));
  const prefix = String(chapter).padStart(4, "0") + "_";
  const filename = (await readdir(join(bookDir, "chapters")))
    .find(name => name.startsWith(prefix) && name.endsWith(".md"));
  if (!filename || (plan.stateHash && plan.stateHash !== productionStateHash(state))) return undefined;
  const content = await readFile(join(bookDir, "chapters", filename), "utf8");
  if (chapterReviewContentHash(content, chapter) !== plan.contentHash) return undefined;
  return {
    source: relativePath.replaceAll("\\", "/"),
    reason: "Model working proposal for unwritten events. It can replace earlier planning assignments. Author locks and published facts take precedence.",
    protection: "protected",
    excerpt: JSON.stringify({ ...plan, origin: "model-proposal" }),
  };
}
