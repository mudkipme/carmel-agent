import { collaborationConnectionSchema } from "@carmel-agent/shared";
import { and, eq, or } from "drizzle-orm";
import { z } from "zod";
import { collaborations as C } from "../db/schema.ts";
import { createRouter, mount } from "../openapi/routes.ts";
import * as S from "../openapi/schemas.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import { findAll, findOne } from "../services/db-helpers.ts";
import * as svc from "./service.ts";

const scope = (c: { get(k: "user"): { id: string }; req: { param(k: "agentId"): string } }) =>
  [c.get("user").id, c.req.param("agentId")] as const;

export function createCollaborationRoutes() {
  const route = createRouter();
  const on = mount(route, "Agents", [403]);

  on(
    "GET /agents/{agentId}/collaborators getCollaborators",
    {
      ok: [
        z.array(S.CollaboratorSchema),
        "Agents this user and source agent may contact, with their capabilities.",
      ],
    },
    (c) => svc.readCollaborators(...scope(c)),
  );
  on(
    "GET /agents/{agentId}/collaboration-connections getCollaborationConnections",
    {
      ok: [
        z.array(S.CollaborationConnectionSchema),
        "Owner-managed directional collaboration grants.",
      ],
    },
    (c) => svc.readConnections(...scope(c)),
  );
  on(
    "PUT /agents/{agentId}/collaboration-connections saveCollaborationConnection",
    {
      body: collaborationConnectionSchema,
      ok: [z.array(S.CollaborationConnectionSchema), "Saved connections."],
    },
    (c) => svc.saveConnection(...scope(c), c.req.valid("json")),
  );
  on(
    "GET /agents/{agentId}/collaborations getCollaborations",
    {
      ok: [
        z.array(S.CollaborationSummarySchema),
        "This user's explicit collaborations involving this agent.",
      ],
      errors: [404],
    },
    (c) => {
      const [userId, agentId] = scope(c);
      if (!readVisibleAgent(userId, agentId)) return c.json({ error: "Agent not found." }, 404);
      return findAll(
        C,
        and(eq(C.userId, userId), or(eq(C.sourceAgentId, agentId), eq(C.targetAgentId, agentId))),
      ).map((row) => ({ ...row, sourceKey: undefined }));
    },
  );
  on(
    "POST /agents/{agentId}/collaborations/{id}/cancel cancelCollaboration",
    {
      ok: [
        z.object({ cancelled: z.boolean().optional() }),
        "Outstanding delegated work stopped; existing changes are retained.",
      ],
      errors: [403, 404],
    },
    (c) => {
      const [userId, agentId] = scope(c);
      const row = findOne(
        C,
        and(eq(C.id, c.req.param("id")), eq(C.userId, userId), eq(C.sourceAgentId, agentId)),
      );
      if (!row) return c.json({ error: "Collaboration not found." }, 404);
      return svc.cancelCollaboration(
        { userId, agentId: row.sourceAgentId, sessionId: row.sourceSessionId },
        row.id,
      );
    },
  );
  return route;
}
