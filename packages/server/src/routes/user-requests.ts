import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { secretAnswerSchema } from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { userRequests } from "../db/schema.ts";
import { HttpError } from "../errors.ts";
import { createRouter, mount } from "../openapi/routes.ts";
import { OKSchema, SessionSecretSchema, UserRequestSchema } from "../openapi/schemas.ts";
import { getActiveAgentRunForSession } from "../runtime/run-stream.ts";
import * as secrets from "../services/environment-secrets.ts";
import { withPiSession } from "../services/pi-session-storage.ts";
import * as reqs from "../services/user-requests.ts";

const receiptDesc = "Safe request receipt. Credential values are never returned.";
const secretScopeDesc = "Credential scope updated or credential revoked.";
const rawJsonRef = (name: string) => ({
  required: true,
  content: { "application/json": { schema: { $ref: `#/components/schemas/${name}` } } },
});

export function createUserRequestRoutes() {
  const route = createRouter();
  const on = mount(route, "Sessions", [400, 403, 404, 409, 500, 503]);

  route.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    await next();
    c.header("cache-control", "no-store");
  });

  const onReq = (
    action: string,
    id: string,
    bodyRef: string | undefined,
    run: (u: string, s: string, r: string, json: () => Promise<unknown>) => unknown,
  ) =>
    on(
      `POST /sessions/{id}/requests/{requestId}/${action} ${id}`,
      {
        ...(bodyRef ? { requestBody: rawJsonRef(bodyRef) } : {}),
        ok: [UserRequestSchema, receiptDesc],
      },
      async (c) => {
        const userId = c.get("user").id;
        const sessionId = c.req.param("id");
        const requestId = c.req.param("requestId");
        await writableRequest(userId, sessionId, requestId);
        return run(userId, sessionId, requestId, () => c.req.json().catch(() => undefined));
      },
    );

  onReq("secret", "provideRequestedSecret", "SecretAnswerRequest", async (u, s, r, json) => {
    const body = secretAnswerSchema.safeParse(await json());
    if (!body.success) throw new HttpError("Invalid secret value.", 400);
    return reqs.answerSecretRequest(u, s, r, body.data.value);
  });
  onReq("answer", "answerUserQuestion", "QuestionAnswerRequest", async (u, s, r, json) =>
    reqs.answerQuestion(u, s, r, await json()),
  );
  onReq("cancel", "cancelUserRequest", undefined, reqs.cancelUserRequest);
  onReq("use-existing", "useRequestedSecret", undefined, reqs.useAvailableSecret);

  on(
    "GET /sessions/{id}/secrets listSessionSecrets",
    { ok: [z.array(SessionSecretSchema), "Effective credential metadata, without values."] },
    (c) => secrets.readSessionSecrets(c.get("user").id, c.req.param("id")),
  );
  on(
    "POST /sessions/{id}/secrets/{secretId}/promote promoteSessionSecret",
    { ok: [SessionSecretSchema, secretScopeDesc] },
    (c) =>
      secrets.promoteSessionSecret(c.get("user").id, c.req.param("id"), c.req.param("secretId")),
  );
  on(
    "POST /sessions/{id}/secrets/{secretId}/demote demoteEnvironmentSecret",
    { ok: [SessionSecretSchema, secretScopeDesc] },
    (c) =>
      secrets.demoteEnvironmentSecret(c.get("user").id, c.req.param("id"), c.req.param("secretId")),
  );
  on(
    "DELETE /sessions/{id}/secrets/{secretId} revokeSessionSecret",
    { ok: [OKSchema, secretScopeDesc] },
    (c) => {
      secrets.revokeSessionSecret(c.get("user").id, c.req.param("id"), c.req.param("secretId"));
      return { ok: true };
    },
  );
  return route;
}

async function writableRequest(userId: string, sessionId: string, requestId: string) {
  const session = secrets.assertSessionOwner(userId, sessionId);
  if (session.issueId) throw new HttpError("Issue attempt history is read-only.", 409);
  const request = db
    .select()
    .from(userRequests)
    .where(and(eq(userRequests.id, requestId), eq(userRequests.sessionId, sessionId)))
    .get();
  if (!request) throw new HttpError("Request not found.", 404);
  await withPiSession(sessionId, async (pi) => {
    if (request.conversationId !== String(pi.conversation.id))
      throw new HttpError("This request belongs to an earlier conversation branch.", 409);
  });
  if (getActiveAgentRunForSession(userId, sessionId))
    throw new HttpError("Wait for the current run to finish before responding.", 409);
}
