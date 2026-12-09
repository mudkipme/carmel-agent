import { z } from "zod";
import { knowledgeSettingsSchema } from "./knowledge.ts";

export const homeMemoryModeSchema = z.enum(["off", "manual", "automatic"]);
export const homeMemoryKindSchema = z.enum(["preference", "fact", "decision"]);
export const homeMemoryPlacementSchema = z.enum(["core", "topic"]);
export const homeMemoryAliasesSchema = z.array(z.string().trim().min(1).max(40)).max(12);
export const homeMemoryInputSchema = z
  .object({
    content: z.string().trim().min(1).max(20_000),
    title: z.string().trim().max(200).default(""),
    scope: z.string().trim().max(120).default(""),
    kind: homeMemoryKindSchema.default("fact"),
    placement: homeMemoryPlacementSchema.default("topic"),
    aliases: homeMemoryAliasesSchema.default([]),
    expiresAt: z.number().int().positive().nullable().default(null),
    aboutUser: z.boolean().optional(),
  })
  .strict();
export const homeMemoryPatchSchema = z
  .object({
    content: z.string().trim().min(1).max(20_000).optional(),
    title: z.string().trim().max(200).optional(),
    scope: z.string().trim().max(120).optional(),
    kind: homeMemoryKindSchema.optional(),
    placement: homeMemoryPlacementSchema.optional(),
    aliases: homeMemoryAliasesSchema.optional(),
    expiresAt: z.number().int().positive().nullable().optional(),
    aboutUser: z.boolean().optional(),
    expectedRevision: z.number().int().positive(),
    pinned: z.boolean().optional(),
  })
  .strict();
export const homeMemoryTidySchema = z
  .object({
    dream: z.boolean().optional(),
  })
  .strict();
export const homeMemorySettingsSchema = z
  .object({
    mode: homeMemoryModeSchema.optional(),
    retrieval: knowledgeSettingsSchema.optional(),
  })
  .strict();
export const homeMemorySearchSchema = z
  .object({
    query: z.string().trim().max(2000).default(""),
    mode: z.enum(["fast", "semantic", "deep"]).default("fast"),
  })
  .strict();
import type { ApiSchemas } from "./api.ts";

export type HomeMemoryInput = z.input<typeof homeMemoryInputSchema>;
export type HomeMemoryPatch = z.input<typeof homeMemoryPatchSchema>;
export type HomeMemoryMode = z.infer<typeof homeMemoryModeSchema>;
export type HomeMemorySearchInput = z.input<typeof homeMemorySearchSchema>;
export type HomeMemory = ApiSchemas["HomeMemory"];
export type HomeMemorySearchHit = ApiSchemas["HomeMemorySearchHit"];
export type HomeMemoryRevision = ApiSchemas["HomeMemoryRevision"];
export type HomeMemoryTidyReport = ApiSchemas["HomeMemoryTidyReport"];
export type HomeMemoryDreamReport = ApiSchemas["HomeMemoryDreamReport"];
export type HomeMemoryCaptureReport = ApiSchemas["HomeMemoryCaptureReport"];
export type HomeMemoryOverview = ApiSchemas["HomeMemoryOverview"];
export type HomeMemorySearchResult = {
  memories: HomeMemorySearchHit[];
  mode: "fast" | "semantic" | "deep";
  warning?: string;
  warnings?: string[];
  reasons?: Array<"semantic_fallback" | "source_stale">;
};
export type HomeMemoryForgettingRule = {
  contentHash: string;
  slotHash: string | null;
  scopeHash: string;
  terms: string[];
};
