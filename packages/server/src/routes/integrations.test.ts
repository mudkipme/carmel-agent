import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../app.ts";
import { initialize } from "../db/index.ts";
import { createApiKey, deleteApiKey } from "../services/api-keys.ts";
import { eq } from "drizzle-orm";
import { ensureHome, readHome } from "../services/agent-homes.ts";
import { byId, updateRows } from "../services/db-helpers.ts";
import { agents, homeEvents } from "../db/schema.ts";
import {
  createSession,
  createModelRef,
  createProviderConfig,
  createUser,
  userMessage,
} from "../test-support.ts";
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

test("Home follows the key owner and agent mode, queues once and stops only the live reply", async () => {
  const { userId, agentId, modelRefId } = createSession();
  const path = "/agents/" + agentId;
  const reader = createApiKey(userId, "reader", {
    scopes: ["sessions:read"],
    agentIds: [agentId],
  }).key;
  const runner = createApiKey(userId, "runner", {
    scopes: ["agents:run"],
    agentIds: [agentId],
  }).key;
  const body = { requestId: "one", text: "from Slateport", modelRefId, thinkingLevel: "off" };
  assert.equal((await api(reader, path + "/home/messages", body)).status, 403);
  assert.equal((await api(reader, path + "/home/abort", {})).status, 403);
  assert.equal((await api(runner, path + "/home/events")).status, 403);
  assert.equal(
    (await api(reader, "/agents/" + createSession({ userId }).agentId + "/home/events")).status,
    404,
  );
  assert.match(await (await api(reader, path + "/home/events")).text(), /"messages":\[\]/);
  assert.ok(!readHome(userId, agentId));
  const home = ensureHome(userId, agentId);
  await replacePiSessionMessages(home.sessionId, [userMessage("home only")]);
  assert.equal((await api(reader, path + "/sessions/" + home.sessionId)).status, 404);
  assert.doesNotMatch(
    await (await api(reader, path + "/sessions")).text(),
    new RegExp(home.sessionId),
  );
  assert.match(await (await api(reader, path + "/home/events")).text(), /home only/);
  let stopped = false;
  const run = createActiveAgentRun({
    userId,
    sessionId: home.sessionId,
    runId: "home-test",
    abort: () => {
      stopped = true;
    },
  });
  try {
    const response = await api(runner, path + "/home/messages", body);
    assert.equal(response.status, 202);
    const { eventId } = (await response.json()) as { eventId: string };
    const event = byId(homeEvents, eventId)!;
    assert.equal(event.sessionId, home.sessionId);
    assert.equal(event.modelRefId, modelRefId);
    assert.equal(event.thinkingLevel, "off");
    assert.equal(event.prompt.text, body.text);
    assert.deepEqual(await (await api(runner, path + "/home/messages", body)).json(), { eventId });
    assert.equal((await api(runner, path + "/home/abort", {})).status, 200);
    assert.ok(stopped);
    assert.equal(byId(homeEvents, eventId)?.status, "queued");
  } finally {
    finishAgentRun(run);
  }
  updateRows(agents, { conversationMode: "sessions_only" }, eq(agents.id, agentId));
  assert.equal((await api(reader, path + "/home/events")).status, 404);
  assert.equal((await api(runner, path + "/home/messages", body)).status, 404);
});

test("chat options expose visible models and effort defaults without provider settings", async () => {
  const { userId, agentId, modelRefId, sessionId } = createSession();
  const ownerUserId = createUser();
  const hidden = createModelRef({
    ownerUserId,
    providerConfigId: createProviderConfig(ownerUserId),
  });
  const { key } = createApiKey(userId, "chat", {
    scopes: ["agents:read", "agents:run", "sessions:read"],
    agentIds: [agentId],
  });
  const path = "/agents/" + agentId;
  const options = (await (await api(key, path + "/chat-options")).json()) as {
    defaultModelRefId: string;
    models: { id: string }[];
  };
  assert.equal(options.defaultModelRefId, modelRefId);
  assert.deepEqual(
    options.models.find((m) => m.id === modelRefId),
    { id: modelRefId, label: "Test", thinkingLevels: ["off"], defaultThinkingLevel: "off" },
  );
  assert.ok(!options.models.some((m) => m.id === hidden));
  const body = { modelRefId: hidden, text: "private", thinkingLevel: "low" };
  assert.equal((await api(key, path + "/runs", body)).status, 400);
  assert.equal((await api(key, path + "/runs", { ...body, sessionId })).status, 404);
  assert.equal(
    (await api(key, path + "/home/messages", { ...body, requestId: "test" })).status,
    404,
  );
  assert.equal(
    (await api(key, path + "/runs", { text: "test", thinkingLevel: "invalid" })).status,
    400,
  );
});
