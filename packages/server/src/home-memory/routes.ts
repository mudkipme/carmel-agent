import * as Shared from "@carmel-agent/shared";
import { z } from "zod";
import { createRouter, forTag, mount } from "../openapi/routes.ts";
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
const raw = forTag("Agents", []);
const untagged = <T extends { tags?: string[] }>(def: T) => (delete def.tags, def);

export function createHomeMemoryRoutes() {
  const route = createRouter();
  const on = mount(route, "Agents", { errors: [400, 404, 409], okDesc: "Successful operation" });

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
    "PATCH /agents/{agentId}/home/memory/settings setHomeMemorySettings",
    {
      body: Shared.homeMemorySettingsSchema,
      ok: z.object({
        retrieval: S.KnowledgeSettingsSchema,
        mode: z.enum(["off", "manual", "automatic"]),
      }),
    },
    (c) => {
      const { mode, retrieval } = svc.setHomeMemorySettings(...scope(c), c.req.valid("json"));
      return { mode, retrieval };
    },
  );
  route.openapi(
    untagged(
      raw("post", "/agents/{agentId}/home/memory/search", "searchHomeMemory", {
        body: Shared.homeMemorySearchSchema,
        ok: [
          z.object({
            memories: z.array(S.HomeMemorySearchHitSchema),
            mode: z.enum(["fast", "semantic", "deep"]),
            warning: z.string().optional(),
            warnings: z.array(z.string()).optional(),
            reasons: z.array(z.enum(["semantic_fallback", "source_stale"])).optional(),
          }),
          "Private Home search results",
        ],
      }),
    ),
    async (c) =>
      c.json(await searchHomeMemory(...scope(c), c.req.valid("json"), c.req.raw.signal), 200),
  );
  route.openapi(
    untagged(
      raw("post", "/agents/{agentId}/home/memory/refresh", "refreshHomeMemoryIndex", {
        body: Shared.indexRefreshSchema,
        status: 202,
        ok: [S.OKSchema, "Private Home index refresh started"],
      }),
    ),
    async (c) => (
      await refreshHomeMemoryIndex(...scope(c), c.req.valid("json")),
      c.json({ ok: true }, 202)
    ),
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
