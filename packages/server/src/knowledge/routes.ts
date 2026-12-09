import { indexRefreshSchema } from "@carmel-agent/shared";
import { createRouter, mount } from "../openapi/routes.ts";
import * as S from "../openapi/schemas.ts";
import * as svc from "./service.ts";

const scope = (c: { get(k: "user"): { id: string }; req: { param(k: "agentId"): string } }) =>
  [c.get("user").id, c.req.param("agentId")] as const;

export function createKnowledgeRoutes() {
  const route = createRouter();
  const on = mount(route, "Knowledge", [400, 403, 404, 409, 503]);

  on("GET /agents/{agentId}/knowledge getKnowledge", { ok: S.KnowledgeOverviewSchema }, (c) =>
    svc.knowledgeOverview(...scope(c)),
  );
  on(
    "PUT /agents/{agentId}/knowledge/settings saveKnowledgeSettings",
    { body: S.KnowledgeSettingsSchema, ok: S.KnowledgeSettingsSchema },
    (c) => svc.saveKnowledgeSettings(...scope(c), c.req.valid("json")),
  );
  on(
    "GET /agents/{agentId}/knowledge/settings getKnowledgeSettings",
    {
      summary: "Read the agent's knowledge settings",
      description:
        "Available to users who can access the agent when its read permission is enabled. Returns settings without scanning documents or starting a knowledge worker.",
      ok: [
        S.KnowledgeSettingsSchema,
        "Current knowledge settings, including defaults when not configured.",
      ],
      errors: [403, 404],
    },
    (c) => svc.readKnowledgeSettings(...scope(c)),
  );
  on(
    "POST /agents/{agentId}/knowledge/sources/preview previewKnowledgeSource",
    { body: S.KnowledgeSourcePreviewRequestSchema, ok: S.KnowledgeSourcePreviewSchema },
    (c) => svc.previewKnowledgeSource(...scope(c), c.req.valid("json")),
  );
  on(
    "POST /agents/{agentId}/knowledge/sources addKnowledgeSource",
    { body: S.KnowledgeSourceRequestSchema, status: 201, ok: S.KnowledgeSourceSchema },
    (c) => svc.addKnowledgeSource(...scope(c), c.req.valid("json")),
  );
  on(
    "DELETE /agents/{agentId}/knowledge/sources/{sourceId} disconnectKnowledgeSource",
    { ok: S.OKSchema },
    async (c) => (
      await svc.deleteKnowledgeSource(...scope(c), c.req.param("sourceId")),
      { ok: true }
    ),
  );
  on(
    "POST /agents/{agentId}/knowledge/search searchKnowledge",
    { body: S.KnowledgeSearchRequestSchema, ok: S.KnowledgeSearchResultSchema },
    (c) => svc.searchKnowledge(...scope(c), c.req.valid("json"), c.req.raw.signal),
  );
  on(
    "POST /agents/{agentId}/knowledge/read readKnowledge",
    { body: S.KnowledgeReadRequestSchema, ok: S.KnowledgeDocumentSchema },
    (c) => svc.readKnowledge(...scope(c), c.req.valid("json")),
  );
  on(
    "POST /agents/{agentId}/knowledge/refresh refreshKnowledge",
    {
      body: indexRefreshSchema.meta({ id: "KnowledgeRefreshRequest" }),
      status: 202,
      ok: S.OKSchema,
    },
    async (c) => {
      const { embed, allowDownloads, deep } = c.req.valid("json");
      await svc.refreshKnowledge(...scope(c), embed, allowDownloads, deep);
      return { ok: true };
    },
  );
  return route;
}
