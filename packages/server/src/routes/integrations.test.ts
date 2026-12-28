import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../app.ts";
import { initialize } from "../db/index.ts";
import { createApiKey, deleteApiKey } from "../services/api-keys.ts";
import { createSession, userMessage } from "../test-support.ts";
import { replacePiSessionMessages } from "../services/pi-session-storage.ts";
import { createActiveAgentRun, finishAgentRun, emitRunEvent } from "../runtime/run-stream.ts";

initialize();
const app = createApp();
const api = (key: string, path: string, body?: unknown) =>
  app.request("/api/integrations" + path, {
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    method: body ? "POST" : "GET",
    body: JSON.stringify(body),
  });

test("integration keys enforce scopes, visibility, session ownership and revocation", async () => {
  const { userId, agentId, sessionId } = createSession();
  const other = createSession({ userId });
  const stranger = createSession();
  const path = "/agents/" + agentId;
  const legacy = createApiKey(userId, "legacy");
  assert.equal((await api(legacy.key, "/agents")).status, 403);
  assert.throws(() =>
    createApiKey(userId, "bad", { scopes: ["agents:run"], agentIds: [stranger.agentId] }),
  );
  const { key, id } = createApiKey(userId, "reader", {
    scopes: ["agents:read", "sessions:read", "tasks:read"],
    agentIds: [agentId],
  });
  const headers = { authorization: "Bearer " + key };
  assert.equal((await app.request("/api/v1/models", { headers })).status, 403);
  assert.equal((await app.request("/api/bootstrap", { headers })).status, 401);
  assert.equal((await app.request("/api/api-keys", { headers })).status, 401);
  const listed = (await (await api(key, "/agents")).json()) as { agents: { id: string }[] };
  assert.deepEqual(
    listed.agents.map((a) => a.id),
    [agentId],
  );
  assert.equal((await api(key, "/agents/" + other.agentId + "/sessions")).status, 404);
  assert.equal((await api(key, path + "/sessions/" + other.sessionId)).status, 404);
  assert.equal((await api(key, path + "/sessions/" + stranger.sessionId)).status, 404);
  assert.equal((await api(key, path + "/runs", { sessionId, text: "no" })).status, 403);
  assert.equal((await api(key, path + "/knowledge/search", { query: "demo" })).status, 403);
  assert.equal((await api(key, path + "/tasks")).status, 200);
  assert.equal(
    (await api(key, path + "/tasks", { title: "Task", description: "Test" })).status,
    403,
  );
  await replacePiSessionMessages(sessionId, [userMessage("A question")]);
  const events = await api(key, path + "/sessions/" + sessionId + "/events");
  assert.match(await events.text(), /A question/);
  deleteApiKey(userId, id);
  assert.equal((await api(key, path + "/sessions")).status, 401);
});

test("a scoped key follows and stops an active run", async () => {
  const { userId, agentId, sessionId } = createSession();
  const { key } = createApiKey(userId, "client", {
    scopes: ["sessions:read", "agents:run"],
    agentIds: [agentId],
  });
  const path = "/agents/" + agentId + "/sessions/" + sessionId;
  let stopped = false;
  const active = createActiveAgentRun({
    userId,
    sessionId,
    runId: "integration-run",
    abort: () => {
      stopped = true;
    },
  });
  try {
    const response = await api(key, path + "/events");
    const reader = response.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /"busy":true/);
    emitRunEvent(active, { type: "message_end", message: userMessage("fresh") });
    assert.match(new TextDecoder().decode((await reader.read()).value), /fresh/);
    assert.equal((await api(key, path + "/abort", {})).status, 200);
    assert.ok(stopped);
    finishAgentRun(active);
    assert.match(new TextDecoder().decode((await reader.read()).value), /"busy":false/);
  } finally {
    if (!active.finished) finishAgentRun(active);
  }
});
