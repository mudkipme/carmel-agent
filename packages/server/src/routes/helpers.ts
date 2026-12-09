import { z } from "zod";
import { eq } from "drizzle-orm";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createRouter, mount } from "../openapi/routes.ts";
import { HelperSummarySchema, SessionSchema } from "../openapi/schemas.ts";
import { db } from "../db/index.ts";
import { helperHosts, sessions } from "../db/schema.ts";
import { HttpError } from "../errors.ts";
import * as helpers from "../runtime/helpers.ts";
import { serializeSession } from "../serializers.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import { readPiSessionPage, withPiSession } from "../services/pi-session-storage.ts";

export function createHelperRoutes() {
  const route = createRouter();
  const on = mount(route, "Sessions", [404]);

  on(
    "GET /sessions/{id}/helpers getSessionHelpers",
    {
      ok: [
        z.object({
          helpers: z.array(HelperSummarySchema),
          error: z.string().nullable(),
          tasks: z.array(
            z.object({
              id: z.number().int(),
              kind: z.string(),
              state: z.string(),
              background: z.boolean(),
            }),
          ),
        }),
        "Helper state",
      ],
    },
    (c) => {
      const row = requireHelperSession(c.get("user").id, c.req.param("id"));
      return withPiSession(row.id, async (pi) => {
        const inspection = await pi.native.inspect(BACKGROUND_CONTEXT);
        return {
          helpers: await helpers.readHelpers(pi),
          error:
            db.select().from(helperHosts).where(eq(helperHosts.sessionId, row.id)).get()?.error ??
            null,
          tasks: inspection.tasks.map((t) => ({
            id: t.record.id,
            kind: t.record.kind,
            state: t.state.kind,
            background: t.record.background,
          })),
        };
      });
    },
  );

  on(
    "GET /sessions/{id}/helpers/{helperId} getSessionHelper",
    {
      q: ["before"],
      ok: [z.object({ helper: HelperSummarySchema, session: SessionSchema }), "Helper state"],
    },
    (c) => {
      const row = requireHelperSession(c.get("user").id, c.req.param("id"));
      const helperId = Number(c.req.param("helperId"));
      return withPiSession(row.id, async (pi) => {
        const helper = (await helpers.readHelpers(pi)).find((h) => h.id === helperId);
        const conversation = helper
          ? await pi.native.conversation(helper.id as ConversationId, BACKGROUND_CONTEXT)
          : undefined;
        if (!helper || !conversation) throw new HttpError("Subtask not found.", 404);
        const page = await readPiSessionPage({ ...pi, conversation }, c.req.query("before"));
        const messages = page.entries.flatMap((e) => (e.type === "message" ? [e] : []));
        return {
          helper,
          session: serializeSession({
            ...row,
            messages: messages.map((e) => e.message),
            messageEntryIds: messages.map((e) => e.id),
            olderCursor: page.olderCursor,
          }),
        };
      });
    },
  );

  on("POST /sessions/{id}/helpers/resume resumeSessionHelpers", { ok: true }, async (c) => {
    const { id } = requireHelperSession(c.get("user").id, c.req.param("id"));
    db.update(helperHosts).set({ error: null }).where(eq(helperHosts.sessionId, id)).run();
    await helpers.resumeHelperHost(id);
  });

  on("POST /sessions/{id}/helpers/stop stopSessionHelpers", { ok: true }, (c) =>
    helpers.stopAllHelpers(requireHelperSession(c.get("user").id, c.req.param("id")).id),
  );

  on("POST /sessions/{id}/helpers/{helperId}/stop stopSessionHelper", { ok: true }, (c) =>
    withPiSession(requireHelperSession(c.get("user").id, c.req.param("id")).id, async (pi) => {
      const helperId = Number(c.req.param("helperId"));
      if (!(await helpers.readHelpers(pi)).some((h) => h.id === helperId))
        throw new HttpError("Subtask not found.", 404);
      await helpers.stopHelper(pi, helperId);
    }),
  );

  return route;
}

function requireHelperSession(userId: string, sessionId: string) {
  const row = db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
  if (!row || row.userId !== userId || !readVisibleAgent(row.userId, row.agentId))
    throw new HttpError("Session not found.", 404);
  return row;
}
