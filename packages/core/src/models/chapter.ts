import { z } from "zod";
import { LengthTelemetrySchema, LengthSpecSchema } from "./length-governance.js";
import { ObservationSchema } from "./observation.js";

/**
 * @deprecated First-chapter blind review was removed. Retained read-only so
 * persisted chapter indexes that still contain the field keep loading; never
 * written or read by production code.
 */
const OpeningReviewSchema = z.object({
  contentHash: z.string().min(1),
  summary: z.string().min(1),
  verdict: z.enum(["pass", "revise"]).optional(),
  reading: z.object({ assessment: z.enum(["strong", "adequate", "material_issue"]), evidence: z.string().min(1), reason: z.string().min(1) }).strict().optional(),
  checks: z.object({
    naturalness: z.object({ assessment: z.enum(["strong", "adequate", "material_issue"]), evidence: z.string().min(1), reason: z.string().min(1) }).strict(),
    immersion: z.object({ assessment: z.enum(["strong", "adequate", "material_issue"]), evidence: z.string().min(1), reason: z.string().min(1) }).strict(),
    voice: z.object({ assessment: z.enum(["strong", "adequate", "material_issue"]), evidence: z.string().min(1), reason: z.string().min(1) }).strict(),
    premise: z.object({ assessment: z.enum(["strong", "adequate", "material_issue"]), evidence: z.string().min(1), reason: z.string().min(1) }).strict(),
    payoff: z.object({ assessment: z.enum(["strong", "adequate", "material_issue"]), evidence: z.string().min(1), reason: z.string().min(1) }).strict(),
    momentum: z.object({ assessment: z.enum(["strong", "adequate", "material_issue"]), evidence: z.string().min(1), reason: z.string().min(1) }).strict(),
    prose: z.object({ assessment: z.enum(["strong", "adequate", "material_issue"]), evidence: z.string().min(1), reason: z.string().min(1) }).strict(),
  }).strict().optional(),
  tokenUsage: z.object({ promptTokens: z.number().int(), completionTokens: z.number().int(), totalTokens: z.number().int() }).strict().optional(),
}).strict();

export const ChapterMetaSchema = z.object({
  number: z.number().int().min(1),
  title: z.string(),
  wordCount: z.number().int(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  observations: z.array(ObservationSchema),
  /** @deprecated Read-only legacy field; the first-chapter blind review no longer runs. */
  openingReview: OpeningReviewSchema.optional(),
  /** @deprecated Read-only legacy field; the first-chapter blind review no longer runs. */
  openingReviewHistory: z.array(OpeningReviewSchema).optional(),
  pendingStateProjection: z.object({
    status: z.literal("degraded"), lastAppliedChapter: z.number().int().min(0),
    missingStages: z.array(z.literal("state-projection")).length(1), code: z.string().min(1),
  }).strict().optional(),
  provenance: z.enum(["generated", "imported", "edited"]),
  reviewedContentHash: z.string().optional(),
  productionSources: z.object({
    authorRequest: z.string().optional(),
    workingPlan: z.literal("model-proposal"),
    review: z.literal("automatic-review"),
  }).strict().optional(),
  lengthTelemetry: LengthTelemetrySchema.optional(),
  lengthSpec: LengthSpecSchema.optional(),
  tokenUsage: z.object({
    promptTokens: z.number().int(),
    completionTokens: z.number().int(),
    totalTokens: z.number().int(),
  }).strict().optional(),
}).strict();

export type ChapterMeta = z.infer<typeof ChapterMetaSchema>;
