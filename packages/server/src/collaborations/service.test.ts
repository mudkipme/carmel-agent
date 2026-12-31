import test from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, initialize } from "../db/index.ts";
import { agents, sessions, issues, collaborations } from "../db/schema.ts";
import { createAgent, createModelRef, createSession, createUser } from "../test-support.ts";
import {
  authorizeCollaboration,
  saveConnection,
  listCollaborators,
  createCollaboration,
  collaborationView,
  assertReceiverAccess,
  cancelCollaboration,
  readCollaboration,
  dispatchCollaborations,
  sendCollaborationMessage,
  waitForCollaboration,
} from "./service.ts";
import { createServerExecution } from "../runtime/tools.ts";
import { createCollaborationTools } from "./tools.ts";
import { BACKGROUND_CONTEXT } from "../effectors/pi-durable/index.ts";
initialize();
function fixture() {
  const userId = createUser();
  const { sessionId } = createSession({ userId });
  const source = db.select().from(sessions).where(eq(sessions.id, sessionId)).get()!;
  const target = createAgent({
    ownerUserId: userId,
    defaultModelRefId: createModelRef({ ownerUserId: userId }),
  });
  const owner = { userId, agentId: source.agentId, sessionId };
  const grant = { consult: true, createTask: true, queueTask: false };
  const connect = () => {
    saveConnection(userId, source.agentId, {
      peerAgentId: target,
      direction: "outgoing",
      capabilities: grant,
    });
  };
  return { userId, source, target, owner, grant, connect };
}
const brief = {
  title: "Research",
  description: "Find facts",
  criteria: [],
  priority: "normal" as const,
  queue: false,
};
test("outgoing grants authorize one direction while preserving ownership and user visibility", () => {
  const f = fixture();
  assert.throws(() => authorizeCollaboration(f.userId, f.source.agentId, f.target, "consult"));
  saveConnection(f.userId, f.source.agentId, {
    peerAgentId: f.target,
    direction: "outgoing",
    capabilities: f.grant,
  });
  assert.equal(listCollaborators(f.owner)[0]?.agentId, f.target);
  assert.throws(() => authorizeCollaboration(f.userId, f.target, f.source.agentId, "consult"));
  saveConnection(f.userId, f.target, {
    peerAgentId: f.source.agentId,
    direction: "outgoing",
    capabilities: f.grant,
  });
  assert.doesNotThrow(() =>
    authorizeCollaboration(f.userId, f.target, f.source.agentId, "consult"),
  );
  assert.throws(() => authorizeCollaboration(createUser(), f.source.agentId, f.target, "consult"));
  assert.throws(() =>
    saveConnection(createUser(), f.target, {
      peerAgentId: f.source.agentId,
      direction: "outgoing",
      capabilities: f.grant,
    }),
  );
  assert.throws(() => authorizeCollaboration(f.userId, f.source.agentId, f.target, "queueTask"));
  db.update(agents)
    .set({ ownerUserId: createUser(), shared: true })
    .where(eq(agents.id, f.target))
    .run();
  assert.doesNotThrow(() =>
    authorizeCollaboration(f.userId, f.source.agentId, f.target, "consult"),
  );
  assert.throws(() =>
    saveConnection(f.userId, f.target, {
      peerAgentId: f.source.agentId,
      direction: "outgoing",
      capabilities: f.grant,
    }),
  );
  db.update(agents).set({ shared: false }).where(eq(agents.id, f.target)).run();
  assert.throws(() => authorizeCollaboration(f.userId, f.source.agentId, f.target, "consult"));
});
test("delegation is idempotent and requires owner adoption without queue permission", () => {
  const f = fixture();
  f.connect();
  const result = createCollaboration(f.owner, f.target, "call", brief.description, brief);
  assert.equal(
    createCollaboration(f.owner, f.target, "call", brief.description, brief).id,
    result.id,
  );
  const issue = db.select().from(issues).where(eq(issues.id, result.targetIssueId!)).get()!;
  assert.equal(issue.agentId, f.target);
  assert.equal(issue.userId, f.userId);
  assert.equal(issue.status, "proposed");
  assert.equal(result.status, "proposed");
  assert.equal(issue.collaborationId, result.id);
  assert.throws(() =>
    createCollaboration(f.owner, f.target, "execute", brief.description, { ...brief, queue: true }),
  );
  assert.throws(() => assertReceiverAccess("", issue.id));
  assert.throws(() => collaborationView({ ...f.owner, userId: createUser() }, result.id));
  assert.throws(() =>
    collaborationView(
      { ...f.owner, sessionId: createSession({ userId: f.userId }).sessionId },
      result.id,
    ),
  );
});
test("proposals cannot be awaited or executed before adoption and leave all four collaboration slots free", async () => {
  const f = fixture();
  f.connect();
  const { adoptIssue, readIssueView, runIssue, removeIssueFromQueue } =
    await import("../issues/service.ts");
  const proposal = createCollaboration(f.owner, f.target, "proposal", "Brief", brief);
  const issueId = proposal.targetIssueId!;
  assert.equal(waitForCollaboration(f.owner, proposal.id).waiting, false);
  await assert.rejects(runIssue(f.userId, f.target, issueId, {}), /Adopt/);
  const consults = Array.from({ length: 4 }, (_, i) =>
    createCollaboration(f.owner, f.target, `consult-${i}`, "Question"),
  );
  assert.throws(() => createCollaboration(f.owner, f.target, "full", "Question"), /maximum four/);
  assert.equal(createCollaboration(f.owner, f.target, "extra", "Brief", brief).status, "proposed");
  assert.throws(() => adoptIssue(f.userId, f.target, issueId), /maximum four/);
  for (const consult of consults) cancelCollaboration(f.owner, consult.id);
  assert.equal(adoptIssue(f.userId, f.target, issueId).status, "queued");
  assert.doesNotThrow(() => assertReceiverAccess("", issueId));
  assert.throws(() => authorizeCollaboration(f.userId, f.source.agentId, f.target, "queueTask"));
  assert.throws(() => adoptIssue(f.userId, f.target, issueId), /not awaiting/);
  removeIssueFromQueue(f.userId, f.target, issueId);
  assert.equal(readIssueView(f.userId, f.target, issueId).status, "backlog");
  assert.equal(readCollaboration(f.owner, proposal.id).status, "failed");
  f.grant.createTask = false;
  f.connect();
  assert.throws(() => assertReceiverAccess("", issueId));
});

test("proposals stay private to the owner of both agents", () => {
  const f = fixture();
  f.connect();
  db.update(agents)
    .set({ ownerUserId: createUser(), shared: true })
    .where(eq(agents.id, f.target))
    .run();
  assert.throws(
    () => createCollaboration(f.owner, f.target, "other", "Brief", brief),
    /must own both agents/,
  );
  assert.equal(db.select().from(issues).where(eq(issues.agentId, f.target)).get(), undefined);
});

test("consultation tools and environment exclude mutation, shell, MCP, history and further delegation", async () => {
  const f = fixture();
  f.connect();
  const result = createCollaboration(f.owner, f.target, "call", "Question");
  const { sessionId: targetSession } = createSession({ userId: f.userId });
  db.update(sessions)
    .set({ agentId: f.target, collaborationId: result.id })
    .where(eq(sessions.id, targetSession))
    .run();
  db.update(collaborations)
    .set({ targetSessionId: targetSession, status: "working" })
    .where(eq(collaborations.id, result.id))
    .run();
  db.update(agents)
    .set({
      permissions: { read: true, write: true, edit: true, bash: true, network: true },
      codemodeEnabled: true,
    })
    .where(eq(agents.id, f.target))
    .run();
  const execution = createServerExecution(
    db.select().from(agents).where(eq(agents.id, f.target)).get()!,
    undefined,
    f.userId,
    targetSession,
  );
  try {
    await execution.prepare();
    const names = execution
      .resolveTools(
        createCollaborationTools(
          { userId: f.userId, agentId: f.target, sessionId: targetSession },
          true,
        ),
      )
      .map((tool) => tool.name);
    assert.ok(names.includes("read"));
    for (const forbidden of [
      "write",
      "edit",
      "bash",
      "codemode",
      "session_search",
      "session_read",
      "ask_agent",
      "delegate_task",
      "schedule_task",
    ])
      assert.ok(!names.includes(forbidden), forbidden);
    assert.equal(execution.env.agent.permissions.bash, false);
    assert.equal(execution.env.agent.permissions.write, false);
    assert.throws(() =>
      createCollaboration(
        { userId: f.userId, agentId: f.target, sessionId: targetSession },
        f.source.agentId,
        "nested",
        "Nested",
      ),
    );
    saveConnection(f.userId, f.source.agentId, {
      peerAgentId: f.target,
      direction: "outgoing",
      capabilities: { ...f.grant, consult: false },
    });
    assert.throws(() => assertReceiverAccess(targetSession));
  } finally {
    await execution.cleanup(BACKGROUND_CONTEXT);
  }
});
test("persistent scope denies retries after deletion of a collaboration", () => {
  const f = fixture();
  f.connect();
  const result = createCollaboration(f.owner, f.target, "task", "Brief", brief);
  db.delete(collaborations).where(eq(collaborations.id, result.id)).run();
  assert.throws(() => assertReceiverAccess("", result.targetIssueId));
});
test("cancellation closes linked work and denies receiver execution", () => {
  const f = fixture();
  f.connect();
  const result = createCollaboration(f.owner, f.target, "task", "Brief", brief);
  cancelCollaboration(f.owner, result.id);
  assert.equal(
    db.select().from(issues).where(eq(issues.id, result.targetIssueId!)).get()?.status,
    "cancelled",
  );
  assert.throws(() => assertReceiverAccess("", result.targetIssueId));
  assert.equal(readCollaboration(f.owner, result.id).status, "cancelled");
});
test("cancelling a delegated task before its first attempt settles the collaboration", async () => {
  const f = fixture();
  f.connect();
  const result = createCollaboration(f.owner, f.target, "task", "Brief", brief);
  const { cancelIssue, reopenIssue } = await import("../issues/service.ts");
  cancelIssue(f.userId, f.target, result.targetIssueId!);
  await dispatchCollaborations();
  const row = readCollaboration(f.owner, result.id);
  assert.equal(row.status, "failed");
  assert.equal(row.waiting, false);
  assert.equal(row.answer, "The delegated task was cancelled before it started.");
  assert.equal(reopenIssue(f.userId, f.target, result.targetIssueId!).status, "proposed");
  assert.equal(readCollaboration(f.owner, result.id).status, "proposed");
});

test("early results keep a registered wait until the parent attempt settles", async () => {
  const f = fixture();
  f.connect();
  const result = createCollaboration(f.owner, f.target, "ask", "Question");
  const { createIssue } = await import("../issues/service.ts");
  const parent = createIssue(f.userId, f.source.agentId, brief);
  db.update(collaborations)
    .set({ sourceIssueId: parent.id, status: "answered", answer: "Evidence", waiting: true })
    .where(eq(collaborations.id, result.id))
    .run();
  db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, parent.id)).run();
  await dispatchCollaborations();
  assert.equal(readCollaboration(f.owner, result.id).waiting, true);
  assert.equal(readCollaboration(f.owner, result.id).deliveredKey, null);
  db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, parent.id)).run();
  await dispatchCollaborations();
  assert.equal(readCollaboration(f.owner, result.id).waiting, false);
});

test("stopping a collaboration releases the waiting parent without starting another run", async () => {
  const f = fixture();
  f.connect();
  const { createIssue, readIssueView } = await import("../issues/service.ts");
  const parent = createIssue(f.userId, f.source.agentId, brief);
  db.update(sessions).set({ issueId: parent.id }).where(eq(sessions.id, f.source.id)).run();
  db.update(issues)
    .set({ sessionId: f.source.id, status: "in_progress" })
    .where(eq(issues.id, parent.id))
    .run();
  const result = createCollaboration(f.owner, f.target, "ask", "Question");
  waitForCollaboration(f.owner, result.id);
  db.update(issues).set({ status: "waiting" }).where(eq(issues.id, parent.id)).run();
  cancelCollaboration(f.owner, result.id);
  const current = readIssueView(f.userId, f.source.agentId, parent.id);
  assert.equal(current.status, "backlog");
  assert.equal(current.verdictSummary, undefined);
  assert.equal(current.attempts.length, 0);
});

test("a closed delegated task rejects a follow-up without recording a phantom exchange", async () => {
  const f = fixture();
  f.grant.queueTask = true;
  f.connect();
  const result = createCollaboration(f.owner, f.target, "task", "Brief", brief);
  const { cancelIssue } = await import("../issues/service.ts");
  cancelIssue(f.userId, f.target, result.targetIssueId!);
  await assert.rejects(sendCollaborationMessage(f.owner, result.id, "Do more"), /closed/);
  assert.equal(collaborationView(f.owner, result.id).messages.length, 1);
});

test("stopping Home leaves the delegation alive and makes its eventual reply passive", async () => {
  const f = fixture();
  f.connect();
  const { ensureHome } = await import("../services/agent-homes.ts");
  const { stopHome } = await import("../services/home-events.ts");
  const { homeEvents } = await import("../db/schema.ts");
  const home = ensureHome(f.userId, f.source.agentId);
  const owner = { ...f.owner, sessionId: home.sessionId };
  const row = createCollaboration(owner, f.target, "ask", "Question");
  waitForCollaboration(owner, row.id);
  await stopHome(f.userId, f.source.agentId);
  assert.equal(readCollaboration(owner, row.id).status, "queued");
  db.update(collaborations)
    .set({ status: "answered", answer: "Peer evidence" })
    .where(eq(collaborations.id, row.id))
    .run();
  await dispatchCollaborations();
  const event = db.select().from(homeEvents).where(eq(homeEvents.sessionId, home.sessionId)).get();
  assert.equal(event?.kind, "notice");
  assert.equal(event?.prompt.collaboration?.answer, "Peer evidence");
});
