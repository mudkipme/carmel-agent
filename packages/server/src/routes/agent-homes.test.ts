import test from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { AuthVariables } from "../auth.ts";
import { db, initialize } from "../db/index.ts";
import { homeEvents, users, issues } from "../db/schema.ts";
import { createActiveAgentRun, finishAgentRun } from "../runtime/run-stream.ts";
import { ensureHome } from "../services/agent-homes.ts";
import { admitHomeInput } from "../services/home-events.ts";
import { replacePiSessionMessages } from "../services/pi-session-storage.ts";
import { createUserRequest } from "../services/user-requests.ts";
import { createSession } from "../test-support.ts";
import { createHomeRoutes } from "./agent-homes.ts";

initialize();

function createTestApp(userId: string) {
  const user = db.select().from(users).where(eq(users.id, userId)).get();
  assert.ok(user);
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use("*", async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.route("/", createHomeRoutes());
  return app;
}

function insertHomeEvent(
  sessionId: string,
  event: {
    id: string;
    status: "failed" | "done";
    createdAt: number;
    finishedAt?: number;
    error?: string;
  },
) {
  db.insert(homeEvents)
    .values({
      id: event.id,
      sessionId,
      sourceKey: `${sessionId}:${event.id}`,
      kind: "input",
      origin: "web",
      prompt: { text: "test" },
      status: event.status,
      error: event.error,
      createdAt: event.createdAt,
      finishedAt: event.finishedAt ?? event.createdAt,
    })
    .run();
}

test("Home identifies queued web messages by request ID before dispatch", async () => {
  const { userId, agentId } = createSession();
  const app = createTestApp(userId);
  const event = admitHomeInput(userId, agentId, {
    sourceKey: "web:first-send",
    origin: "web",
    prompt: { text: "Hello" },
  });
  const res = await app.request(`/agents/${agentId}/home`);
  const { events } = (await res.json()) as { events: { id: string; requestId?: string }[] };
  assert.equal(events[0]?.id, event.id);
  assert.equal(events[0]?.requestId, "first-send");
});

test("a later successful reply clears an older Home failure", async () => {
  const fixture = createSession();
  const home = ensureHome(fixture.userId, fixture.agentId);
  const app = createTestApp(fixture.userId);
  insertHomeEvent(home.sessionId, {
    id: "home_event_failure",
    status: "failed",
    createdAt: 1,
    error: "The model provider failed to answer.",
  });

  const failed = (await (await app.request(`/agents/${fixture.agentId}/home`)).json()) as {
    events: Array<{ id: string; error?: string }>;
  };
  assert.equal(failed.events[0]?.error, "The model provider failed to answer.");

  insertHomeEvent(home.sessionId, { id: "home_event_success", status: "done", createdAt: 2 });
  const recovered = (await (await app.request(`/agents/${fixture.agentId}/home`)).json()) as {
    events: Array<{ id: string; error?: string }>;
  };
  assert.equal(recovered.events[0]?.id, "home_event_failure");
  assert.equal(recovered.events[0]?.error, undefined);
});

test("an older reply that fails last is still the current failure", async () => {
  const fixture = createSession();
  const home = ensureHome(fixture.userId, fixture.agentId);
  const app = createTestApp(fixture.userId);
  insertHomeEvent(home.sessionId, {
    id: "home_event_slow_failure",
    status: "failed",
    createdAt: 1,
    finishedAt: 10,
    error: "The slow reply failed.",
  });
  insertHomeEvent(home.sessionId, {
    id: "home_event_fast_success",
    status: "done",
    createdAt: 2,
    finishedAt: 3,
  });

  const status = (await (await app.request(`/agents/${fixture.agentId}/home`)).json()) as {
    events: Array<{ id: string; error?: string }>;
  };
  assert.equal(
    status.events.find((event) => event.id === "home_event_slow_failure")?.error,
    "The slow reply failed.",
  );
});

test("dismissing a Home failure keeps it hidden", async () => {
  const fixture = createSession();
  const home = ensureHome(fixture.userId, fixture.agentId);
  const app = createTestApp(fixture.userId);
  insertHomeEvent(home.sessionId, {
    id: "home_event_dismissed",
    status: "failed",
    createdAt: 1,
    error: "The model provider failed to answer.",
  });

  const dismissed = await app.request(
    `/agents/${fixture.agentId}/home/events/home_event_dismissed/dismiss`,
    { method: "POST" },
  );
  assert.equal(dismissed.status, 200);

  const status = (await (await app.request(`/agents/${fixture.agentId}/home`)).json()) as {
    events: Array<{ id: string; error?: string }>;
  };
  assert.equal(status.events[0]?.error, undefined);
  assert.ok(
    db.select().from(homeEvents).where(eq(homeEvents.id, "home_event_dismissed")).get()
      ?.errorDismissedAt,
  );
});

test("home summaries include running and attention sessions even without a Home row", async () => {
  const fixture = createSession();
  const app = createTestApp(fixture.userId);

  createUserRequest(
    { sessionId: fixture.sessionId, conversationId: "conv_1", callId: "call_1" },
    "question",
    {
      question: "Proceed?",
      options: [{ id: "yes", label: "Yes" }],
      multiple: false,
      allowFreeText: false,
    },
  );
  const run = createActiveAgentRun({
    runId: "run_summary_test",
    userId: fixture.userId,
    sessionId: fixture.sessionId,
    abort: () => {},
  });
  try {
    const summaries = (await (await app.request("/homes")).json()) as Array<{
      agentId: string;
      runningSessionIds?: string[];
      attentionSessionIds?: string[];
    }>;
    const match = summaries.find((s) => s.agentId === fixture.agentId);
    assert.ok(match);
    assert.deepEqual(match.runningSessionIds, [fixture.sessionId]);
    assert.deepEqual(match.attentionSessionIds, [fixture.sessionId]);
  } finally {
    finishAgentRun(run);
  }
});

test("moving Home to a session forks into a standalone session and resets Home context", async () => {
  const fixture = createSession();
  const home = ensureHome(fixture.userId, fixture.agentId);
  await replacePiSessionMessages(home.sessionId, [
    {
      role: "user",
      content: [{ type: "text", text: "Help me refactor the session sidebar" }],
      timestamp: Date.now(),
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Sure, let's break down the sidebar zones." }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: {
        input: 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    },
  ]);

  const app = createTestApp(fixture.userId);
  const res = await app.request(`/agents/${fixture.agentId}/home/move-to-session`, {
    method: "POST",
  });
  assert.equal(res.status, 201);
  const created = (await res.json()) as {
    id: string;
    title: string;
    home?: boolean;
    messages: unknown[];
  };
  assert.notEqual(created.id, home.sessionId);
  assert.equal(created.home, undefined);
  assert.equal(created.title, "Help me refactor the session sidebar");
  assert.equal(created.messages.length, 2);
});

test("the Tasks badge counts failed and stopped work until queued or closed", async () => {
  const { userId, agentId } = createSession();
  const { createIssue } = await import("../issues/service.ts");
  for (const [status, lastRunOutcome] of [
    ["backlog", "failed"],
    ["backlog", "cancelled"],
    ["queued", "failed"],
    ["cancelled", "cancelled"],
    ["in_review", "succeeded"],
    ["backlog", "succeeded"],
  ] as const) {
    const issue = createIssue(userId, agentId, { title: status, description: "" });
    db.update(issues).set({ status, lastRunOutcome }).where(eq(issues.id, issue.id)).run();
  }
  const summaries = (await (await createTestApp(userId).request("/homes")).json()) as {
    agentId: string;
    tasksAttentionCount: number;
  }[];
  assert.equal(summaries.find((s) => s.agentId === agentId)?.tasksAttentionCount, 3);
});
