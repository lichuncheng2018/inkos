import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { z } from "zod";
import type { PlanChapterOutput } from "../agents/planner.js";
import { LengthSpecSchema, type LengthSpec } from "../models/length-governance.js";
import {
  ChapterIntentSchema,
  ChapterMemoSchema,
  type ChapterIntent,
} from "../models/input-governance.js";

/**
 * The typed JSON cache is authoritative. The sibling intent Markdown is only
 * a human-readable projection and is never parsed back into runtime state.
 */

const PersistedPlanSchema = z.object({
  version: z.literal(2),
  intent: ChapterIntentSchema,
  memo: ChapterMemoSchema,
  plannerInputs: z.array(z.string()),
  readerReviewed: z.boolean().optional(),
  capacity: z.object({ status: z.literal("enough"), reason: z.string(), suggestedTarget: z.number().int().positive().optional() }).optional(),
  reviewedLength: LengthSpecSchema.optional(),
  instructionHash: z.string().optional(),
});

function hashInstruction(instruction?: string): string | undefined {
  const text = instruction?.trim();
  return text ? createHash("sha256").update(text).digest("hex") : undefined;
}

const PLAN_AUTHORITIES = [
  "brief.md",
  "book_rules.md",
  "book_rules.json",
  "outline/story_frame.md",
  "outline/volume_map.md",
];

function planPath(bookDir: string, chapterNumber: number): string {
  const runtimeDir = join(bookDir, "story", "runtime");
  const padded = String(chapterNumber).padStart(4, "0");
  return join(runtimeDir, `chapter-${padded}.plan.json`);
}

function intentPath(bookDir: string, chapterNumber: number): string {
  const runtimeDir = join(bookDir, "story", "runtime");
  const padded = String(chapterNumber).padStart(4, "0");
  return join(runtimeDir, `chapter-${padded}.intent.md`);
}

export async function savePersistedPlan(
  bookDir: string,
  plan: PlanChapterOutput,
  reviewedLength?: LengthSpec,
  instruction?: string,
): Promise<void> {
  const value = PersistedPlanSchema.parse({
    version: 2,
    intent: plan.intent,
    memo: plan.memo,
    plannerInputs: plan.plannerInputs,
    readerReviewed: plan.readerReviewed,
    capacity: plan.capacity?.status === "enough" ? plan.capacity : undefined,
    reviewedLength,
    instructionHash: hashInstruction(instruction),
  });
  await writeFile(planPath(bookDir, plan.memo.chapter), `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

export async function loadPersistedPlan(
  bookDir: string,
  chapterNumber: number,
  instruction?: string,
): Promise<(PlanChapterOutput & { readonly reviewedLength?: LengthSpec }) | null> {
  let raw: string;
  let planUpdatedAt: number;
  const path = planPath(bookDir, chapterNumber);
  try {
    const planStat = await stat(path);
    planUpdatedAt = planStat.mtimeMs;
    raw = await readFile(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  const persisted: z.infer<typeof PersistedPlanSchema> = PersistedPlanSchema.parse(JSON.parse(raw));
  if (persisted.memo.chapter !== chapterNumber || persisted.intent.chapter !== chapterNumber) {
    throw new Error(`Persisted plan chapter identity does not match chapter ${chapterNumber}.`);
  }
  const instructionHash = hashInstruction(instruction);
  if (instructionHash && instructionHash !== persisted.instructionHash) return null;

  const controlSources = ["author_intent.md", "current_focus.md"]
    .filter((source) => persisted.plannerInputs.includes(`story/${source}`));
  const authorityTimes = await Promise.all([...PLAN_AUTHORITIES, ...controlSources].map(async (source) => {
    try {
      return (await stat(join(bookDir, "story", source))).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }));
  if (authorityTimes.some((updatedAt) => updatedAt > planUpdatedAt)) return null;

  let intentMarkdown = persisted.memo.body;
  try {
    intentMarkdown = await readFile(intentPath(bookDir, chapterNumber), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  return {
    intent: persisted.intent,
    memo: persisted.memo,
    intentMarkdown,
    plannerInputs: persisted.plannerInputs,
    runtimePath: intentPath(bookDir, chapterNumber),
    ...(persisted.readerReviewed ? { readerReviewed: true } : {}),
    ...(persisted.capacity ? { capacity: persisted.capacity, reviewedLength: persisted.reviewedLength } : {}),
  };
}

export function relativeToBookDir(bookDir: string, absolutePath: string): string {
  return relative(bookDir, absolutePath).replaceAll("\\", "/");
}
