import test from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionShare, SharedConversation } from "@carmel-agent/shared";
import { createApp } from "../app.ts";
import type { AuthVariables } from "../auth.ts";
import { db, initialize } from "../db/index.ts";
import { sessions, users } from "../db/schema.ts";
import * as piStorage from "../services/pi-session-storage.ts";
import { createSession, createUser, userMessage } from "../test-support.ts";
import { createSessionRoutes } from "./sessions.ts";

initialize();

const png = Buffer.from("shared-image").toString("base64");
const assistant = (content: unknown[], stopReason = "stop") =>
  ({ role: "assistant", content, stopReason, timestamp: Date.now() }) as unknown as AgentMessage;

test("a public share shows user messages and final answers, frozen until the owner updates it", async () => {
  const fixture = createSession();
  await piStorage.replacePiSessionMessages(fixture.sessionId, [
    {
      role: "user",
      content: [
        { type: "text", text: "What is in this picture?" },
        { type: "image", data: png, mimeType: "image/png" },
      ],
      timestamp: Date.now(),
    } as unknown as AgentMessage,
    assistant([
      { type: "thinking", thinking: "private reasoning" },
      { type: "text", text: "Let me look at the workspace." },
      { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "cat secret.txt" } },
    ]),
    {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "bash",
      content: [{ type: "text", text: "top-secret-output" }],
      isError: false,
      timestamp: Date.now(),
    } as unknown as AgentMessage,
    assistant([{ type: "text", text: "It is a cat." }]),
  ]);
  const owner = createOwnerApp(fixture.userId);
  const app = createApp();

  assert.equal(await (await owner.request(`/sessions/${fixture.sessionId}/share`)).json(), null);
  const created = await owner.request(`/sessions/${fixture.sessionId}/share`, { method: "PUT" });
  assert.equal(created.status, 200);
  const { token } = (await created.json()) as SessionShare;

  const read = async () => {
    const res = await app.request(`/api/public/shares/${token}`);
    assert.equal(res.status, 200);
    return (await res.json()) as SharedConversation;
  };
  const shared = await read();
  assert.deepEqual(
    shared.messages.map((m) => [m.role, m.text, m.images.length]),
    [
      ["user", "What is in this picture?", 1],
      ["assistant", "It is a cat.", 0],
    ],
  );
  assert.doesNotMatch(
    JSON.stringify(shared),
    /private reasoning|workspace|secret|call_1|entryId|session_/,
  );
  const image = await app.request(shared.messages[0]!.images[0]!.url);
  assert.equal(image.status, 200);
  assert.equal(Buffer.from(await image.arrayBuffer()).toString(), "shared-image");
  assert.equal((await app.request(`/api/public/shares/${token}/images/1`)).status, 404);

  db.update(sessions).set({ title: "Renamed" }).where(eq(sessions.id, fixture.sessionId)).run();
  await piStorage.replacePiSessionMessages(fixture.sessionId, [
    userMessage("A later question"),
    assistant([{ type: "text", text: "A later answer" }]),
  ]);
  assert.equal((await read()).messages[1]!.text, "It is a cat.");

  const updated = await owner.request(`/sessions/${fixture.sessionId}/share`, { method: "PUT" });
  assert.equal(((await updated.json()) as SessionShare).token, token);
  const refreshed = await read();
  assert.equal(refreshed.title, "Renamed");
  assert.deepEqual(
    refreshed.messages.map((m) => m.text),
    ["A later question", "A later answer"],
  );

  const stranger = createOwnerApp(createUser());
  assert.equal(
    (await stranger.request(`/sessions/${fixture.sessionId}/share`, { method: "DELETE" })).status,
    404,
  );
  await owner.request(`/sessions/${fixture.sessionId}/share`, { method: "DELETE" });
  assert.equal((await app.request(`/api/public/shares/${token}`)).status, 404);
});

test("deleting a session removes its public share", async () => {
  const fixture = createSession();
  await piStorage.replacePiSessionMessages(fixture.sessionId, [userMessage("Hello")]);
  const owner = createOwnerApp(fixture.userId);
  const { token } = (await (
    await owner.request(`/sessions/${fixture.sessionId}/share`, { method: "PUT" })
  ).json()) as SessionShare;
  db.delete(sessions).where(eq(sessions.id, fixture.sessionId)).run();
  assert.equal((await createApp().request(`/api/public/shares/${token}`)).status, 404);
});

function createOwnerApp(userId: string) {
  const user = db.select().from(users).where(eq(users.id, userId)).get();
  assert.ok(user);
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use("*", async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.route("/", createSessionRoutes());
  return app;
}
