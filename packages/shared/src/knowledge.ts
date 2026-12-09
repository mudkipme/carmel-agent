import { z } from "zod";
import type { ApiSchemas } from "./api.ts";

export const knowledgeSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  acceleration: z.enum(["auto", "cpu", "vulkan", "cuda"]).default("auto"),
});
export type KnowledgeSettings = z.infer<typeof knowledgeSettingsSchema>;
export const knowledgeIgnorePatternsSchema = z
  .array(z.string().trim().min(1).max(200))
  .max(50)
  .default([]);
export const knowledgeSourceInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  path: z.string().trim().min(1).max(2000),
  description: z.string().trim().max(1000).default(""),
  ignorePatterns: knowledgeIgnorePatternsSchema,
});
export type KnowledgeSourceInput = z.input<typeof knowledgeSourceInputSchema>;
export type KnowledgeSource = z.output<typeof knowledgeSourceInputSchema> & {
  id: string;
  agentId: string;
  createdAt: number;
};
export const knowledgeSourcePreviewRequestSchema = z
  .object({
    path: z.string().trim().min(1).max(2000),
    ignorePatterns: knowledgeIgnorePatternsSchema,
  })
  .strict();
export type KnowledgeSourcePreviewRequest = z.input<typeof knowledgeSourcePreviewRequestSchema>;
export type KnowledgeSourcePreviewSample = ApiSchemas["KnowledgeSourcePreviewSample"];
export type KnowledgeSourcePreview = ApiSchemas["KnowledgeSourcePreview"];
export const knowledgeSearchSchema = z.object({
  query: z.string().trim().min(1).max(2000),
  mode: z.enum(["fast", "semantic", "deep"]).default("fast"),
  sourceId: z.string().max(100).optional(),
  limit: z.number().int().min(1).max(20).default(8),
});
export type KnowledgeSearchInput = z.input<typeof knowledgeSearchSchema>;
/**
 * Refresh a qmd index. Knowledge and Home memory run the same worker, so they
 * share this request shape; keeping it here stops their validation drifting.
 */
export const indexRefreshSchema = z
  .object({
    embed: z.boolean().default(false),
    allowDownloads: z.boolean().default(false),
    deep: z.boolean().default(false),
  })
  .strict();
export type IndexRefreshCommand = z.infer<typeof indexRefreshSchema>;
export const knowledgeReadSchema = z.object({
  sourceId: z.string().min(1).max(100),
  path: z.string().min(1).max(2000),
  fromLine: z.number().int().min(1).max(1_000_000).default(1),
  maxLines: z.number().int().min(1).max(300).default(100),
});
export type KnowledgeReadInput = z.input<typeof knowledgeReadSchema>;
export type KnowledgeDocument = ApiSchemas["KnowledgeDocument"];
export type KnowledgeHit = ApiSchemas["KnowledgeHit"];
export type KnowledgeSearchReason =
  | "semantic_fallback"
  | "source_stale"
  | "index_uninitialized"
  | "ignored_or_excluded";
export type KnowledgeSearchResult = ApiSchemas["KnowledgeSearchResult"];
export type KnowledgeStatus = ApiSchemas["KnowledgeStatus"];
export type KnowledgeOverview = ApiSchemas["KnowledgeOverview"];
