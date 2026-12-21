import test from "node:test";
import assert from "node:assert/strict";
import type { AgentConfig, SessionMetadata } from "@carmel-agent/shared";
import { resolveShellRoute, type ShellRouteInput } from "./shell-route.ts";

const me = "user_me";
const agentA = agent("agent_a", { ownerUserId: me, bash: true });
const agentB = agent("agent_b", { ownerUserId: "someone_else", bash: true });

function input(overrides: Partial<ShellRouteInput>): ShellRouteInput {
  return {
    view: "chat",
    agents: [agentA, agentB],
    routeSessionLookupDone: false,
    userId: me,
    ...overrides,
  };
}

test("the bare root lands on the last agent opened, else the first", () => {
  assert.deepEqual(resolveShellRoute(input({ lastAgentId: "agent_b" })), {
    kind: "redirect",
    to: "/agents/agent_b/home",
  });
  assert.deepEqual(resolveShellRoute(input({ lastAgentId: "gone" })), {
    kind: "redirect",
    to: "/agents/agent_a/home",
  });
  assert.deepEqual(resolveShellRoute(input({ agents: [] })), { kind: "empty" });
});

test("an agent the user cannot see goes back to the root", () => {
  assert.deepEqual(resolveShellRoute(input({ routeAgentId: "agent_hidden" })), {
    kind: "redirect",
    to: "/",
  });
});

test("a new-session route opens a composer without an existing session", () => {
  assert.deepEqual(resolveShellRoute(input({ routeAgentId: "agent_a" })), {
    kind: "ready",
    agent: agentA,
  });
});

test("a session waits for its lookup, then opens or falls back to history", () => {
  const base = { routeAgentId: "agent_a", routeSessionId: "s1" };
  assert.deepEqual(resolveShellRoute(input(base)), { kind: "loading" });
  assert.deepEqual(resolveShellRoute(input({ ...base, routeSessionLookupDone: true })), {
    kind: "redirect",
    to: "/agents/agent_a/sessions",
  });
  const s1 = session("s1", "agent_a");
  assert.deepEqual(resolveShellRoute(input({ ...base, routeSession: s1 })), {
    kind: "ready",
    agent: agentA,
    session: s1,
  });
});

test("a session linked under the wrong agent moves to its own", () => {
  const s1 = session("s1", "agent_b");
  assert.deepEqual(
    resolveShellRoute(input({ routeAgentId: "agent_a", routeSessionId: "s1", routeSession: s1 })),
    {
      kind: "redirect",
      to: "/agents/agent_b/sessions/s1",
    },
  );
});

test("the terminal is only offered to the owner of an agent that allows bash", () => {
  assert.equal(
    resolveShellRoute(input({ view: "terminal", routeAgentId: "agent_a" })).kind,
    "ready",
  );
  assert.deepEqual(resolveShellRoute(input({ view: "terminal", routeAgentId: "agent_b" })), {
    kind: "redirect",
    to: "/agents/agent_b/home",
  });
});

test("files, sessions, and issues belong to the agent, whatever session the URL does not name", () => {
  assert.deepEqual(resolveShellRoute(input({ view: "files", routeAgentId: "agent_b" })), {
    kind: "ready",
    agent: agentB,
  });
  assert.deepEqual(resolveShellRoute(input({ view: "sessions", routeAgentId: "agent_a" })), {
    kind: "ready",
    agent: agentA,
  });
  assert.deepEqual(resolveShellRoute(input({ view: "tasks", routeAgentId: "agent_a" })), {
    kind: "ready",
    agent: agentA,
  });
});

test("workspace companions stay within the selected agent and signed-in user's sessions", () => {
  const mine = { ...session("s1", "agent_a"), userId: me };
  assert.deepEqual(
    resolveShellRoute(
      input({
        view: "files",
        routeAgentId: "agent_a",
        routeSessionId: mine.id,
        routeSession: mine,
      }),
    ),
    {
      kind: "ready",
      agent: agentA,
      session: mine,
    },
  );
  for (const candidate of [
    { ...mine, agentId: "agent_b" },
    { ...mine, userId: "someone_else" },
  ]) {
    assert.deepEqual(
      resolveShellRoute(
        input({
          view: "files",
          routeAgentId: "agent_a",
          routeSessionId: candidate.id,
          routeSession: candidate,
        }),
      ),
      {
        kind: "ready",
        agent: agentA,
      },
    );
  }
  assert.deepEqual(
    resolveShellRoute(
      input({
        view: "files",
        routeAgentId: "agent_a",
        routeSessionId: "gone",
        routeSessionLookupDone: true,
      }),
    ),
    {
      kind: "ready",
      agent: agentA,
    },
  );
});

test("session-first agents default to a new session and remember the last visited path", () => {
  const sessionFirst = {
    ...agent("agent_s", { ownerUserId: me, bash: false }),
    conversationMode: "sessions" as const,
  };
  const sessionsOnly = {
    ...agent("agent_so", { ownerUserId: me, bash: false }),
    conversationMode: "sessions_only" as const,
  };

  assert.deepEqual(resolveShellRoute(input({ agents: [sessionFirst], lastAgentId: "agent_s" })), {
    kind: "redirect",
    to: "/agents/agent_s/sessions/new",
  });
  assert.deepEqual(
    resolveShellRoute(
      input({
        agents: [sessionFirst],
        lastAgentId: "agent_s",
        lastPathByAgent: { [`${me}:agent_s`]: "/agents/agent_s/sessions/s1" },
      }),
    ),
    { kind: "redirect", to: "/agents/agent_s/sessions/s1" },
  );
  assert.deepEqual(
    resolveShellRoute(
      input({
        agents: [sessionsOnly],
        routeAgentId: "agent_so",
        homeView: true,
      }),
    ),
    { kind: "redirect", to: "/agents/agent_so/sessions/new" },
  );
  assert.deepEqual(
    resolveShellRoute(
      input({
        agents: [sessionsOnly],
        lastAgentId: "agent_so",
        lastPathByAgent: { [`${me}:agent_so`]: "/agents/agent_so/home" },
      }),
    ),
    { kind: "redirect", to: "/agents/agent_so/sessions/new" },
  );
});

function agent(id: string, options: { ownerUserId: string; bash: boolean }) {
  return {
    id,
    ownerUserId: options.ownerUserId,
    shared: true,
    permissions: { read: true, write: true, edit: true, bash: options.bash, network: false },
  } as AgentConfig;
}

function session(id: string, agentId: string) {
  return { id, agentId, userId: me, title: id, updatedAt: 1, createdAt: 1 } as SessionMetadata;
}
