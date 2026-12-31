import * as Shared from "@carmel-agent/shared";
import { z } from "zod";
import { createRouter, mount } from "../openapi/routes.ts";
import * as S from "../openapi/schemas.ts";
import { refreshHomeMemoryIndex, searchHomeMemory } from "./search.ts";
import * as svc from "./service.ts";
import { tidyAndDreamHomeMemories, undoHomeMemoryUpkeep } from "./upkeep.ts";

const qParam = (
  name: string,
  schema: Record<string, unknown>,
  required = false,
  description?: string,
) => ({ name, in: "query" as const, required, ...(description ? { description } : {}), schema });

const preventLearningParam = qParam(
  "preventLearning",
  { type: "boolean", default: true },
  false,
  "Prevent automatic relearning of removed facts. Explicitly saving a fact again clears its restriction.",
);

type AgentCtx = { get(k: "user"): { id: string }; req: { param(k: "agentId"): string } };
const scope = (c: AgentCtx) => [c.get("user").id, c.req.param("agentId")] as const;

export function createHomeMemoryRoutes() {
  const route = createRouter();
  const on = mount(route, "Agents", { errors: [400, 404, 409], okDesc: "Successful operation" });
  const raw = mount(route, undefined);

  on(
    "GET /agents/{agentId}/home/memory getHomeMemory",
    {
      parameters: [
        qParam("q", { type: "string", maxLength: 200 }),
        qParam("offset", { type: "integer", minimum: 0 }),
      ],
      ok: S.HomeMemoryOverviewSchema,
    },
    (c) =>
      svc.readHomeMemoryOverview(
        ...scope(c),
        c.req.query("q")?.slice(0, 200) ?? "",
        Math.max(0, Math.min(100000, Number(c.req.query("offset")) || 0)),
      ),
  );
  on(
    "GET /agents/{agentId}/home/memory/notice getHomeMemoryNotice",
    {
      ok: z.object({
        lastCaptureAt: z.number().nullable(),
        changes: z.array(z.object({ id: z.string(), revision: z.number().int() })),
      }),
    },
    (c) => {
      const { mode, lastCaptureAt, lastCapture } = svc.readHomeMemorySettings(...scope(c));
      return { lastCaptureAt, changes: mode === "automatic" ? (lastCapture?.changes ?? []) : [] };
    },
  );
  on(
    "PATCH /agents/{agentId}/home/memory/settings setHomeMemorySettings",
    {
      body: Shared.homeMemorySettingsSchema,
      ok: z.object({
        retrieval: S.KnowledgeSettingsSchema,
        mode: z.enum(["off", "manual", "automatic"]),
        crossSessionLearning: z.boolean(),
      }),
    },
    (c) => {
      const { mode, retrieval, crossSessionLearnAfter } = svc.setHomeMemorySettings(
        ...scope(c),
        c.req.valid("json"),
      );
      return { mode, retrieval, crossSessionLearning: crossSessionLearnAfter !== null };
    },
  );
  raw(
    "POST /agents/{agentId}/home/memory/search searchHomeMemory",
    {
      body: Shared.homeMemorySearchSchema,
      ok: [
        z.object({
          memories: z.array(S.HomeMemorySearchHitSchema),
          mode: Shared.searchModeSchema,
          warning: z.string().optional(),
          warnings: z.array(z.string()).optional(),
          reasons: z.array(z.enum(["semantic_fallback", "source_stale"])).optional(),
        }),
        "Private Home search results",
      ],
    },
    (c) => searchHomeMemory(...scope(c), c.req.valid("json"), c.req.raw.signal),
  );
  raw(
    "POST /agents/{agentId}/home/memory/refresh refreshHomeMemoryIndex",
    {
      status: 202,
      ok: [S.OKSchema, "Private Home index refresh started"],
    },
    (c) => {
      refreshHomeMemoryIndex(...scope(c));
      return { ok: true };
    },
  );
  on(
    "POST /agents/{agentId}/home/memory/tidy tidyHomeMemory",
    {
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: { dream: { type: "boolean" } },
            },
          },
        },
      },
      ok: [S.HomeMemoryUpkeepSchema, "Private Home memory tidy and upkeep report"],
    },
    async (c) => {
      const parsed = Shared.homeMemoryTidySchema.safeParse(
        (await c.req.json().catch(() => ({}))) ?? {},
      );
      return parsed.success
        ? tidyAndDreamHomeMemories(...scope(c), { dream: parsed.data.dream })
        : c.json({ error: "Invalid tidy options." }, 400);
    },
  );
  on(
    "POST /agents/{agentId}/home/memory/undo-upkeep undoHomeMemoryUpkeep",
    { ok: [S.HomeMemoryOverviewSchema, "Restored Private Home memory overview"] },
    (c) => undoHomeMemoryUpkeep(...scope(c)),
  );
  on(
    "POST /agents/{agentId}/home/memory createHomeMemory",
    {
      body: Shared.homeMemoryInputSchema.meta({ id: "HomeMemoryInput" }),
      status: 201,
      ok: S.HomeMemorySchema,
    },
    (c) => svc.saveHomeMemory(...scope(c), c.req.valid("json")),
  );
  on(
    "PATCH /agents/{agentId}/home/memory/{id} editHomeMemory",
    { body: Shared.homeMemoryPatchSchema.meta({ id: "HomeMemoryPatch" }), ok: S.HomeMemorySchema },
    (c) => svc.editHomeMemory(...scope(c), c.req.param("id"), c.req.valid("json")),
  );
  on(
    "GET /agents/{agentId}/home/memory/{id}/history getHomeMemoryHistory",
    { ok: z.array(S.HomeMemoryRevisionSchema) },
    (c) => svc.homeMemoryHistory(...scope(c), c.req.param("id")),
  );
  on(
    "POST /agents/{agentId}/home/memory/{id}/restore restoreHomeMemory",
    {
      body: z
        .object({
          revision: z.number().int().positive(),
          expectedRevision: z.number().int().positive(),
        })
        .strict(),
      ok: S.HomeMemorySchema,
    },
    (c) => {
      const { revision, expectedRevision } = c.req.valid("json");
      return svc.restoreHomeMemory(...scope(c), c.req.param("id"), revision, expectedRevision);
    },
  );

  on(
    "GET /agents/{agentId}/home/memory/{id}/sources getHomeMemorySources",
    {
      ok: z.object({
        version: z.string(),
        conversations: z.array(
          z.object({
            title: z.string(),
            messages: z.array(
              z.object({
                role: z.enum(["user", "assistant", "toolResult"]),
                text: z.string(),
                images: z.number().int(),
              }),
            ),
          }),
        ),
      }),
    },
    (c) => svc.previewHomeMemorySources(...scope(c), c.req.param("id")),
  );
  on(
    "POST /agents/{agentId}/home/memory/{id}/delete-sources deleteHomeMemorySources",
    { body: z.object({ version: z.string().length(64) }).strict(), ok: S.OKSchema },
    async (c) => {
      await svc.deleteHomeMemorySources(
        ...scope(c),
        c.req.param("id"),
        c.req.valid("json").version,
      );
      return { ok: true };
    },
  );

  const forget = async (
    c: AgentCtx & {
      req: { query(k: string): string | undefined };
      json(b: unknown, s: 400): Response;
    },
    id?: string,
  ) => {
    const rev = id ? Number(c.req.query("revision")) : undefined;
    if (id && (!Number.isSafeInteger(rev) || rev! < 1))
      return c.json({ error: "A memory revision is required." }, 400);
    const prevent = z
      .enum(["true", "false"])
      .default("true")
      .safeParse(c.req.query("preventLearning"));
    if (!prevent.success) return c.json({ error: "preventLearning must be true or false." }, 400);
    await svc.forgetHomeMemory(...scope(c), id, rev, prevent.data === "true");
    return { ok: true };
  };
  on(
    "DELETE /agents/{agentId}/home/memory/{id} forgetHomeMemory",
    {
      parameters: [preventLearningParam, qParam("revision", { type: "integer", minimum: 1 }, true)],
      ok: S.OKSchema,
    },
    (c) => forget(c, c.req.param("id")),
  );
  on(
    "DELETE /agents/{agentId}/home/memory clearHomeMemory",
    { parameters: [preventLearningParam], ok: S.OKSchema },
    (c) => forget(c),
  );
  return route;
}
