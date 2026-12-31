import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { and, eq } from "drizzle-orm";
import { db, initialize } from "../db/index.ts";
import { agents, homeEvents, issueAttempts, issues, modelRefs } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import {
  agentEnvironmentId,
  createAgent,
  createUser,
  setAgentWorkingDir,
} from "../test-support.ts";
import { loadSession } from "../services/session-store.ts";
import { writeEnvironmentSecret } from "../services/environment-secrets.ts";
import { captureIssueWorkspace, compareIssueWorkspace } from "./results.ts";
import {
  createIssue,
  readIssueView,
  readIssues,
  runIssue,
  sendIssueUpdate,
  moveQueuedIssue,
  removeIssueFromQueue,
  acceptIssue,
  interruptIssue,
  stopIssueQueue,
  startIssueQueue,
  recoverIssueAttempts,
  drainIssueResults,
} from "./service.ts";
import { shutdownActiveRuns } from "../runtime/run-stream.ts";

initialize();

test("the agent runs a reordered queue serially; review releases the slot and preserves each run's files", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, "result.txt"), "before");
    f.provider.hold();
    const first = f.issue("First job");
    await runIssue(f.userId, f.agentId, first.id, {});
    await waitFor(() => f.provider.requests.length === 1);
    const second = f.issue("Second job");
    const third = f.issue("Third job");
    assert.equal((await runIssue(f.userId, f.agentId, second.id, {})).status, "queued");
    assert.equal((await runIssue(f.userId, f.agentId, third.id, {})).status, "queued");
    assert.equal(f.detail(second.id).attempts.length, 0);
    moveQueuedIssue(f.userId, f.agentId, third.id, "up");
    assert.ok(f.detail(third.id).queuePosition! < f.detail(second.id).queuePosition!);
    await assert.rejects(runIssue(f.userId, f.agentId, second.id, {}), /already queued/);
    assert.equal(f.provider.requests.length, 1, "queued jobs must not contact the provider");
    f.provider.release();
    await waitFor(() =>
      [first, second, third].every((issue) => f.detail(issue.id).status === "in_review"),
    );
    assert.deepEqual(
      f.provider.starts.map((text) => text.match(/^# (.*)/)?.[1]),
      ["First job", "Third job", "Second job"],
    );
    assert.equal(f.provider.maxRequests, 1);
    const snapshot = f.detail(first.id).attempts[0]!.snapshot!;
    assert.equal(snapshot.files.find((file) => file.path === "result.txt")?.before, "before");
    assert.equal(snapshot.files.find((file) => file.path === "result.txt")?.after, "version 1");
    assert.equal(await readFile(join(f.root, "result.txt"), "utf8"), "version 3");
    assert.deepEqual(
      f.detail(first.id).attempts[0]!.snapshot,
      snapshot,
      "later jobs must not change a saved result",
    );
    const currentAgent = db.select().from(agents).where(eq(agents.id, f.agentId)).get()!;
    db.update(agents)
      .set({ permissions: { ...currentAgent.permissions, read: false } })
      .where(eq(agents.id, f.agentId))
      .run();
    assert.deepEqual(f.detail(first.id).attempts[0]!.snapshot!.files, []);
    db.update(agents)
      .set({ permissions: currentAgent.permissions })
      .where(eq(agents.id, f.agentId))
      .run();
    acceptIssue(f.userId, f.agentId, first.id);
    assert.equal(f.detail(first.id).status, "done");
  } finally {
    await f.close();
  }
});

test("revisions keep the Pi conversation; a fresh start creates a new one", async () => {
  const f = await fixture();
  try {
    const issue = f.issue("Remember the first brief");
    await runIssue(f.userId, f.agentId, issue.id, {});
    await waitFor(() => f.detail(issue.id).status === "in_review");
    const firstSession = f.detail(issue.id).sessionId;
    await runIssue(f.userId, f.agentId, issue.id, {
      instructions: "Make the second version",
    });
    await waitFor(() => f.detail(issue.id).status === "in_review");
    assert.equal(f.detail(issue.id).sessionId, firstSession);
    const revisionRequest = f.provider.requests.find((body) =>
      lastUser(body).startsWith("Make the second version"),
    )!;
    assert.ok(
      revisionRequest.messages.some(
        (message) =>
          message.role === "user" && contentText(message.content).includes("Work on this task."),
      ),
    );
    assert.ok(revisionRequest.messages.some((message) => message.role === "assistant"));
    const saved = await loadSession(firstSession!);
    assert.equal(saved?.messages.filter((message) => message.role === "user").length, 2);
    await runIssue(f.userId, f.agentId, issue.id, {
      instructions: "Start again",
      fresh: true,
    });
    await waitFor(() => f.detail(issue.id).status === "in_review");
    assert.notEqual(f.detail(issue.id).sessionId, firstSession);
    assert.equal(
      (await loadSession(f.detail(issue.id).sessionId!))?.messages.filter(
        (message) => message.role === "user",
      ).length,
      1,
    );
  } finally {
    await f.close();
  }
});

test("live updates use Pi steering and visibly move from queued to delivered", async () => {
  const f = await fixture();
  try {
    f.provider.hold();
    const issue = f.issue("Work with live feedback");
    await runIssue(f.userId, f.agentId, issue.id, {});
    await waitFor(() => f.provider.requests.length === 1);
    const updated = await sendIssueUpdate(
      f.userId,
      f.agentId,
      issue.id,
      "Use the revised acceptance criterion",
    );
    assert.equal(updated.notes.at(-1)?.delivery, "queued");
    f.provider.releaseWithRead();
    await waitFor(() => f.detail(issue.id).status === "in_review");
    assert.equal(
      f.detail(issue.id).notes.find((note) => note.body === "Use the revised acceptance criterion")
        ?.delivery,
      "delivered",
    );
    assert.ok(
      f.provider.requests.some((body) =>
        body.messages.some(
          (message) =>
            message.role === "user" &&
            contentText(message.content).includes("Use the revised acceptance criterion"),
        ),
      ),
    );
    await assert.rejects(sendIssueUpdate(f.userId, f.agentId, issue.id, "Too late"), /not running/);
  } finally {
    await f.close();
  }
});

test("failed and stopped runs advance the queue; an unreported success cannot enter review", async () => {
  const f = await fixture();
  try {
    f.provider.hold();
    const first = f.issue("Fail this job");
    await runIssue(f.userId, f.agentId, first.id, {});
    await waitFor(() => f.provider.requests.length === 1);
    const second = f.issue("No report for this job");
    await runIssue(f.userId, f.agentId, second.id, {});
    f.provider.release();
    await waitFor(
      () =>
        f.detail(first.id).lastRunOutcome === "failed" &&
        f.detail(second.id).status === "needs_input",
    );
    assert.equal(f.detail(first.id).status, "backlog");
    assert.match(f.detail(first.id).lastRunDetail!, /401|Rejected/);
    assert.match(f.detail(second.id).lastRunDetail!, /without delivering/);
    assert.throws(() => acceptIssue(f.userId, f.agentId, second.id), /awaiting review/);
  } finally {
    await f.close();
  }
});

test("stopping a run advances the queue and never delivers unused steering to the next job", async () => {
  const f = await fixture();
  try {
    f.provider.hold();
    const first = f.issue("Stop this job");
    await runIssue(f.userId, f.agentId, first.id, {});
    await waitFor(() => f.provider.requests.length === 1);
    const second = f.issue("Run after the stop");
    await runIssue(f.userId, f.agentId, second.id, {});
    await sendIssueUpdate(f.userId, f.agentId, first.id, "Unused update");
    interruptIssue(f.userId, f.agentId, first.id);
    await waitFor(
      () =>
        f.detail(first.id).lastRunOutcome === "cancelled" &&
        f.detail(second.id).status === "in_review",
    );
    assert.equal(
      f.detail(first.id).notes.find((note) => note.body === "Unused update")?.delivery,
      "not_delivered",
    );
    f.provider.release();
    assert.ok(!f.provider.starts.some((text) => text.includes("Unused update")));
  } finally {
    await f.close();
  }
});

test("shared agents serialize all owners' work while their queues and commands remain private", async () => {
  const f = await fixture();
  try {
    db.update(agents).set({ shared: true }).where(eq(agents.id, f.agentId)).run();
    f.provider.hold();
    const first = f.issue("Owner's job");
    await runIssue(f.userId, f.agentId, first.id, {});
    await waitFor(() => f.provider.requests.length === 1);
    const otherUser = createUser();
    const privateJob = createIssue(otherUser, f.agentId, {
      title: "Private job",
      description: "",
    });
    const queued = await runIssue(otherUser, f.agentId, privateJob.id, {
      instructions: "Private instructions",
    });
    assert.equal(queued.status, "queued");
    assert.deepEqual(
      readIssues(otherUser, f.agentId).map((issue) => issue.id),
      [privateJob.id],
    );
    assert.equal(readIssues(f.userId, f.agentId).length, 1);
    assert.throws(() => moveQueuedIssue(f.userId, f.agentId, privateJob.id, "up"), /not found/);
    assert.ok(!("queuedCommand" in queued));
    removeIssueFromQueue(otherUser, f.agentId, privateJob.id);
    assert.ok(
      readIssueView(otherUser, f.agentId, privateJob.id).notes.some(
        (note) => note.kind === "note" && note.body === "Private instructions",
      ),
    );
    assert.equal(readIssueView(otherUser, f.agentId, privateJob.id).status, "backlog");
    f.provider.release();
    await waitFor(() => f.detail(first.id).status === "in_review");
    assert.equal(f.provider.starts.length, 1);
  } finally {
    await f.close();
  }
});

test("a preflight failure in an older job cannot reject admission of a valid queued job", async () => {
  const f = await fixture();
  try {
    stopIssueQueue();
    const invalid = f.issue("Invalid model selection");
    await runIssue(f.userId, f.agentId, invalid.id, { modelRefId: "missing" });
    startIssueQueue();
    const valid = f.issue("Valid job admitted behind a failure");
    const admitted = await runIssue(f.userId, f.agentId, valid.id, {});
    assert.equal(admitted.status, "queued");
    await waitFor(() => f.detail(valid.id).status === "in_review");
    assert.equal(f.detail(invalid.id).lastRunOutcome, "failed");
  } finally {
    startIssueQueue();
    await f.close();
  }
});

test("queued work survives queue shutdown; restart recovery releases stale claims before resuming", async () => {
  const f = await fixture();
  try {
    stopIssueQueue();
    const first = f.issue("Resume after restart");
    assert.equal((await runIssue(f.userId, f.agentId, first.id, {})).status, "queued");
    const stale = f.issue("Interrupted by restart");
    db.insert(issueAttempts)
      .values({
        id: id("attempt"),
        issueId: stale.id,
        instructions: "",
        brief: "Stale",
        outcome: "running",
        createdAt: now(),
      })
      .run();
    db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, stale.id)).run();
    recoverIssueAttempts();
    assert.equal(f.detail(stale.id).lastRunOutcome, "interrupted");
    assert.equal(f.detail(stale.id).running, false);
    startIssueQueue();
    await waitFor(() => f.detail(first.id).status === "in_review");
    assert.equal(f.provider.starts.length, 1);
  } finally {
    startIssueQueue();
    await f.close();
  }
});

test("workspace capture honors permission, excludes secrets and symlinks, and preserves bounded text versions", async () => {
  const f = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "carmel-result-outside-"));
  try {
    const agent = db.select().from(agents).where(eq(agents.id, f.agentId)).get()!;
    await writeFile(join(f.root, "document.md"), "original");
    await writeFile(join(f.root, ".env"), "PRIVATE=secret");
    await writeFile(join(outside, "private.txt"), "private data");
    await symlink(join(outside, "private.txt"), join(f.root, "external.txt"));
    writeEnvironmentSecret(
      f.userId,
      agentEnvironmentId(f.agentId),
      "FIXTURE_TOKEN",
      "captured-secret-value",
    );
    await writeFile(join(f.root, "configuration.txt"), "token=captured-secret-value");
    await writeFile(join(f.root, "oversized.txt"), "x".repeat(300 * 1024));
    const before = await captureIssueWorkspace(agent);
    assert.equal(before.files.get("configuration.txt")?.text, "token=[redacted:FIXTURE_TOKEN]");
    await writeFile(join(f.root, "document.md"), "delivered");
    await writeFile(join(f.root, "oversized.txt"), "now small enough");
    const result = compareIssueWorkspace(before, await captureIssueWorkspace(agent));
    assert.deepEqual(
      result.files.map((file) => file.path),
      ["document.md"],
    );
    assert.equal(result.files[0]?.before, "original");
    assert.equal(result.files[0]?.after, "delivered");
    assert.ok(!JSON.stringify(result).includes("private data"));
    assert.ok(!JSON.stringify(result).includes("PRIVATE"));
    const denied = await captureIssueWorkspace({
      ...agent,
      permissions: { ...agent.permissions, read: false },
    });
    assert.equal(denied.files.size, 0);
    assert.match(denied.warning!, /read permission/);
  } finally {
    await f.close();
    await rm(outside, { recursive: true, force: true });
  }
});

type ProviderBody = {
  messages: { role: string; content?: unknown; tool_call_id?: string }[];
};
function contentText(content: unknown) {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((part) => (typeof part.text === "string" ? part.text : "")).join("\n");
  return "";
}
function lastUser(body: ProviderBody) {
  return contentText(body.messages.findLast((message) => message.role === "user")?.content);
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "carmel-issue-queue-"));
  const userId = createUser();
  const modelRefId = id("model_ref");
  const provider = await fakeProvider(root);
  db.insert(modelRefs)
    .values({
      id: modelRefId,
      ownerUserId: userId,
      label: "Fixture",
      provider: "ollama",
      modelId: modelRefId,
      api: "openai-completions",
      baseUrl: `${provider.url}/v1`,
      input: ["text"],
      reasoning: false,
      createdAt: now(),
      updatedAt: now(),
    })
    .run();
  const agentId = createAgent({
    ownerUserId: userId,
    defaultModelRefId: modelRefId,
  });
  setAgentWorkingDir(agentId, root);
  return {
    root,
    userId,
    agentId,
    provider,
    issue: (title: string) => createIssue(userId, agentId, { title, description: "" }),
    detail: (issueId: string) => readIssueView(userId, agentId, issueId),
    close: async () => {
      provider.release();
      await shutdownActiveRuns();
      await drainIssueResults();
      provider.close();
      db.delete(issues)
        .where(and(eq(issues.userId, userId), eq(issues.agentId, agentId)))
        .run();
      await rm(root, { recursive: true, force: true });
    },
  };
}
async function fakeProvider(root: string) {
  const requests: ProviderBody[] = [];
  const starts: string[] = [];
  let unblock: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  let readOnRelease = false;
  let concurrent = 0;
  let maxRequests = 0;
  let serial = 0;
  let peerAgentId: string | undefined;
  const server = createServer(async (request, response) => {
    if (!request.url?.endsWith("/chat/completions")) {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as ProviderBody;
    requests.push(body);
    concurrent++;
    maxRequests = Math.max(maxRequests, concurrent);
    response.once("close", () => concurrent--);
    const held = gate;
    if (held) {
      gate = undefined;
      await held;
    }
    if (response.destroyed) return;
    const last = lastUser(body);
    const context = body.messages
      .filter((message) => message.role === "system")
      .map((message) => contentText(message.content))
      .join("\n");
    const currentTitle = context.match(/## Task brief\n\n# ([^\n]+)/)?.[1] ?? "";
    if (`${context} ${last}`.includes("Fail this job")) {
      response
        .writeHead(401, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "Rejected fixture" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 0, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    const latestUser = body.messages.findLastIndex((message) => message.role === "user");
    const reported = body.messages
      .slice(latestUser + 1)
      .some((message) => message.role === "tool" && message.tool_call_id?.startsWith("report_"));
    if (readOnRelease) {
      readOnRelease = false;
      send({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "read_fixture",
            type: "function",
            function: {
              name: "read",
              arguments: JSON.stringify({ path: "missing.txt" }),
            },
          },
        ],
      });
      send({}, "tool_calls");
    } else if (
      peerAgentId &&
      (last === "Ask the peer" ||
        (currentTitle === "Yield to peer" && last === "Work on this task."))
    ) {
      send({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "ask_peer",
            type: "function",
            function: {
              name: "ask_agent",
              arguments: JSON.stringify({ agentId: peerAgentId, question: "Find a fact" }),
            },
          },
        ],
      });
      send({}, "tool_calls");
    } else if (last.startsWith("The collaborator reply you were waiting for")) {
      send({ role: "assistant", content: "Combined peer evidence for the original request." });
      send({}, "stop");
    } else if (last.includes("replied:") && !currentTitle) {
      send({ role: "assistant", content: "Finished the scheduled request." });
      send({}, "stop");
    } else if (last.startsWith("Request from agent")) {
      send({ role: "assistant", content: "Consultation evidence from the target." });
      send({}, "stop");
    } else if (reported || `${context} ${last}`.includes("No report")) {
      send({
        role: "assistant",
        content: "The result is ready for your review.",
      });
      send({}, "stop");
    } else {
      starts.push(last === "Work on this task." ? `# ${currentTitle}` : last);
      await writeFile(join(root, "result.txt"), `version ${++serial}`);
      send({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `report_${serial}`,
            type: "function",
            function: {
              name: "report_task",
              arguments: JSON.stringify({
                state: "done",
                summary: `Delivered version ${serial}`,
                evidence: "Verified the result file. No remaining uncertainty.",
              }),
            },
          },
        ],
      });
      send({}, "tool_calls");
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    starts,
    askPeer(agentId: string) {
      peerAgentId = agentId;
    },
    get maxRequests() {
      return maxRequests;
    },
    hold() {
      gate = new Promise<void>((resolve) => {
        unblock = resolve;
      });
    },
    release() {
      unblock?.();
      unblock = undefined;
    },
    releaseWithRead() {
      readOnRelease = true;
      unblock?.();
      unblock = undefined;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 15000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      const attempts = db.select().from(issueAttempts).all();
      throw new Error(
        `Issue test timed out: ${JSON.stringify(attempts.map((attempt) => ({ outcome: attempt.outcome, summary: attempt.summary })))}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("delegated results resume a waiting source task without accepting the receiving task", async () => {
  const f = await fixture();
  const { createSession } = await import("../test-support.ts");
  const { sessions } = await import("../db/schema.ts");
  const { saveConnection, createCollaboration, waitForCollaboration, dispatchCollaborations } =
    await import("../collaborations/service.ts");
  const source = createSession({ userId: f.userId });
  const target = db.select().from(agents).where(eq(agents.id, f.agentId)).get()!;
  db.update(agents)
    .set({
      name: "Research specialist",
      description: "Investigates API behavior and gathers evidence",
    })
    .where(eq(agents.id, f.agentId))
    .run();
  db.update(agents)
    .set({ defaultModelRefId: target.defaultModelRefId })
    .where(eq(agents.id, source.agentId))
    .run();
  setAgentWorkingDir(source.agentId, f.root);
  db.update(sessions)
    .set({ modelRefId: target.defaultModelRefId })
    .where(eq(sessions.id, source.sessionId))
    .run();
  const capabilities = { consult: true, createTask: true, queueTask: true };
  saveConnection(f.userId, source.agentId, {
    peerAgentId: f.agentId,
    direction: "outgoing",
    capabilities,
  });
  const parent = createIssue(f.userId, source.agentId, {
    title: "Parent",
    description: "Collect delegated findings",
  });
  db.update(sessions).set({ issueId: parent.id }).where(eq(sessions.id, source.sessionId)).run();
  db.update(issues)
    .set({ sessionId: source.sessionId, status: "waiting" })
    .where(eq(issues.id, parent.id))
    .run();
  const owner = { userId: f.userId, agentId: source.agentId, sessionId: source.sessionId };
  try {
    const collaboration = createCollaboration(owner, f.agentId, "delegate", "Find facts", {
      title: "Delegated findings",
      description: "Find facts",
      queue: true,
    });
    waitForCollaboration(owner, collaboration.id);
    await waitFor(() => f.detail(collaboration.targetIssueId!).status === "in_review");
    await dispatchCollaborations();
    await waitFor(() => readIssueView(f.userId, source.agentId, parent.id).status === "in_review");
    assert.equal(f.detail(collaboration.targetIssueId!).status, "in_review");
    const receiverPrompt = f.provider.requests
      .flatMap((body) => body.messages)
      .filter((message) => message.role === "system")
      .map((message) => contentText(message.content))
      .find((text) => text.includes("You are receiving collaboration"));
    assert.ok(receiverPrompt);
    assert.doesNotMatch(receiverPrompt, /start_subtask|wait_for_collaboration/);
    const sourcePrompt = f.provider.requests
      .flatMap((body) => body.messages)
      .filter((message) => message.role === "system")
      .map((message) => contentText(message.content))
      .find((text) => text.includes("<available_collaborators>"));
    assert.ok(
      sourcePrompt,
      "the source receives its collaborator catalog without a discovery call",
    );
    assert.ok(sourcePrompt.includes(f.agentId));
    assert.match(sourcePrompt, /Research specialist/);
    assert.match(sourcePrompt, /Investigates API behavior and gathers evidence/);
    assert.match(sourcePrompt, /"consult":true,"createTask":true,"queueTask":true/);
    assert.equal(readIssueView(f.userId, source.agentId, parent.id).attempts.length, 1);
    await dispatchCollaborations();
    assert.equal(readIssueView(f.userId, source.agentId, parent.id).attempts.length, 1);
  } finally {
    await f.close();
    db.delete(issues).where(eq(issues.id, parent.id)).run();
  }
});

test("consultations execute in a target session and retain explicit follow-up exchanges", async () => {
  const f = await fixture();
  const { createSession } = await import("../test-support.ts");
  const {
    saveConnection,
    createCollaboration,
    sendCollaborationMessage,
    readCollaboration,
    dispatchCollaborations,
    drainCollaborationResults,
  } = await import("../collaborations/service.ts");
  const source = createSession({ userId: f.userId });
  const capabilities = { consult: true, createTask: false, queueTask: false };
  saveConnection(f.userId, source.agentId, {
    peerAgentId: f.agentId,
    direction: "outgoing",
    capabilities,
  });
  const owner = { userId: f.userId, agentId: source.agentId, sessionId: source.sessionId };
  try {
    const collaboration = createCollaboration(owner, f.agentId, "ask", "Find a fact");
    await dispatchCollaborations();
    await waitFor(() => readCollaboration(owner, collaboration.id).status === "answered");
    const first = readCollaboration(owner, collaboration.id);
    assert.match(first.answer!, /Consultation evidence/);
    assert.equal((await loadSession(first.targetSessionId!))?.agentId, f.agentId);
    await sendCollaborationMessage(owner, first.id, "Explain the evidence");
    await dispatchCollaborations();
    await waitFor(() => readCollaboration(owner, first.id).status === "answered");
    const followup = readCollaboration(owner, first.id);
    assert.notEqual(followup.targetSessionId, first.targetSessionId);
    assert.ok(
      f.provider.requests.some(
        (body) =>
          lastUser(body).includes("Find a fact") && lastUser(body).includes("Explain the evidence"),
      ),
    );
  } finally {
    await f.close();
    await drainCollaborationResults();
  }
});

test("a task yields on ask_agent, releases its slot, and resumes only after the peer reply is pushed", async () => {
  const f = await fixture();
  const { collaborations } = await import("../db/schema.ts");
  const { saveConnection, dispatchCollaborations, drainCollaborationResults } =
    await import("../collaborations/service.ts");
  const target = createAgent({
    ownerUserId: f.userId,
    defaultModelRefId: db.select().from(agents).where(eq(agents.id, f.agentId)).get()!
      .defaultModelRefId,
  });
  setAgentWorkingDir(target, f.root);
  saveConnection(f.userId, f.agentId, {
    peerAgentId: target,
    direction: "outgoing",
    capabilities: { consult: true, createTask: false, queueTask: false },
  });
  f.provider.askPeer(target);
  try {
    const parent = f.issue("Yield to peer");
    await runIssue(f.userId, f.agentId, parent.id, {});
    await waitFor(() => f.detail(parent.id).status === "waiting");
    assert.equal(f.provider.requests.length, 1, "no provider or shell polling while waiting");
    assert.equal(f.detail(parent.id).running, false);
    const reports = () =>
      db
        .select()
        .from(homeEvents)
        .all()
        .filter((e) => e.prompt.issue?.id === parent.id);
    assert.equal(reports().length, 0);
    await assert.rejects(runIssue(f.userId, f.agentId, parent.id, {}), /Stop the wait/);
    await dispatchCollaborations();
    await waitFor(
      () =>
        db.select().from(collaborations).where(eq(collaborations.sourceIssueId, parent.id)).get()
          ?.status === "answered",
    );
    await dispatchCollaborations();
    await waitFor(() => f.detail(parent.id).status === "in_review");
    assert.equal(f.detail(parent.id).attempts.length, 2);
    assert.equal(reports().length, 1);
  } finally {
    await f.close();
    await drainCollaborationResults();
  }
});

test("scheduled collaboration continues the same firing with its original notification destination", async () => {
  const f = await fixture();
  const { collaborations, agentTasks } = await import("../db/schema.ts");
  const { saveConnection, dispatchCollaborations, drainCollaborationResults, cancelCollaboration } =
    await import("../collaborations/service.ts");
  const { createAgentTask, readTaskRuns, readAgentTask, deleteAgentTask, markInterruptedTaskRuns } =
    await import("../services/agent-tasks.ts");
  const { tick, runTaskNow } = await import("../runtime/task-scheduler.ts");
  const target = createAgent({
    ownerUserId: f.userId,
    defaultModelRefId: db.select().from(agents).where(eq(agents.id, f.agentId)).get()!
      .defaultModelRefId,
  });
  setAgentWorkingDir(target, f.root);
  saveConnection(f.userId, f.agentId, {
    peerAgentId: target,
    direction: "outgoing",
    capabilities: { consult: true, createTask: false, queueTask: false },
  });
  f.provider.askPeer(target);
  const user = { id: f.userId, role: "user" as const };
  const task = createAgentTask(user, f.agentId, {
    name: "Wait",
    prompt: "Ask the peer",
    scheduleKind: "once",
    scheduleValue: new Date(now() + 60_000).toISOString(),
  });
  db.update(agentTasks).set({ notifyPlatform: "telegram" }).where(eq(agentTasks.id, task.id)).run();
  const current = () => readAgentTask(user, f.agentId, task.id);
  const runs = () => readTaskRuns(user, f.agentId, task.id);
  try {
    await tick(task.nextRunAt!);
    const start = runs()[0]!;
    assert.equal(start.outcome, "waiting");
    assert.equal(start.finishedAt, undefined);
    assert.equal(current().lastOutcome, null);
    assert.equal(current().status, "active");
    markInterruptedTaskRuns();
    assert.equal((await runTaskNow(current())).outcome, "skipped");
    const other = createAgentTask(user, f.agentId, {
      name: "Independent",
      prompt: "No report",
      scheduleKind: "once",
      scheduleValue: new Date(task.nextRunAt!).toISOString(),
    });
    const limit = process.env.CARMEL_AGENT_MAX_CONCURRENT_TASKS;
    process.env.CARMEL_AGENT_MAX_CONCURRENT_TASKS = "1";
    try {
      await tick(task.nextRunAt! + 1000);
      assert.equal(readAgentTask(user, f.agentId, other.id).status, "completed");
    } finally {
      if (limit === undefined) delete process.env.CARMEL_AGENT_MAX_CONCURRENT_TASKS;
      else process.env.CARMEL_AGENT_MAX_CONCURRENT_TASKS = limit;
    }
    assert.equal(runs().length, 1);
    await assert.rejects(deleteAgentTask(user, f.agentId, task.id), /in progress/);
    db.update(agentTasks).set({ notifyPlatform: null }).where(eq(agentTasks.id, task.id)).run();
    const peer = () =>
      db
        .select()
        .from(collaborations)
        .where(eq(collaborations.sourceSessionId, start.sessionId!))
        .get()!;
    await dispatchCollaborations();
    await waitFor(() => peer().status === "answered");
    await dispatchCollaborations();
    await waitFor(() => runs()[0]?.outcome === "succeeded");
    assert.equal(runs().length, 1);
    assert.equal(runs()[0]?.id, start.id);
    assert.equal(runs()[0]?.sessionId, start.sessionId);
    assert.equal(current().status, "completed");
    assert.match(
      JSON.stringify(f.provider.requests.at(-1)),
      /saved notification destination is telegram/,
    );
    assert.equal((await runTaskNow(current())).outcome, "running");
    await waitFor(() => runs()[0]?.outcome === "waiting");
    const sessionId = runs()[0]!.sessionId!;
    const second = db
      .select()
      .from(collaborations)
      .where(eq(collaborations.sourceSessionId, sessionId))
      .get()!;
    cancelCollaboration({ userId: f.userId, agentId: f.agentId, sessionId }, second.id);
    assert.equal(runs()[0]?.outcome, "cancelled");
    assert.equal(current().status, "completed");
  } finally {
    await f.close();
    await drainCollaborationResults();
  }
});

test("sessions-only reports stay on the task and skip Home creation", async () => {
  const f = await fixture();
  const { readHome } = await import("../services/agent-homes.ts");
  try {
    db.update(agents)
      .set({ conversationMode: "sessions_only" })
      .where(eq(agents.id, f.agentId))
      .run();
    const task = f.issue("Sessions only");
    await runIssue(f.userId, f.agentId, task.id, {});
    await waitFor(() => f.detail(task.id).status === "in_review");
    assert.ok(f.detail(task.id).attempts[0]?.evidence);
    assert.equal(readHome(f.userId, f.agentId), undefined);
  } finally {
    await f.close();
  }
});

test("the parent report includes a delegated result and tracks independent acceptance", async () => {
  const f = await fixture();
  const { createCollaboration, saveConnection } = await import("../collaborations/service.ts");
  const { adoptIssue } = await import("./service.ts");
  const target = createAgent({
    ownerUserId: f.userId,
    defaultModelRefId: db.select().from(agents).where(eq(agents.id, f.agentId)).get()!
      .defaultModelRefId,
  });
  setAgentWorkingDir(target, f.root);
  saveConnection(f.userId, f.agentId, {
    peerAgentId: target,
    direction: "outgoing",
    capabilities: { consult: false, createTask: true, queueTask: false },
  });
  try {
    const parent = f.issue("Parent");
    await runIssue(f.userId, f.agentId, parent.id, {});
    await waitFor(() => f.detail(parent.id).status === "in_review");
    const owner = {
      userId: f.userId,
      agentId: f.agentId,
      sessionId: f.detail(parent.id).sessionId!,
    };
    const child = createCollaboration(owner, target, "propose", "Inspect", {
      title: "Inspection",
      description: "Inspect",
    }).targetIssueId!;
    const linked = () => f.detail(parent.id).delegatedTasks?.[0];
    assert.equal(linked()?.status, "proposed");
    adoptIssue(f.userId, target, child);
    await waitFor(() => linked()?.status === "in_review");
    assert.equal(linked()?.title, "Inspection");
    assert.match(linked()!.evidence!, /Verified the result file/);
    acceptIssue(f.userId, target, child);
    assert.equal(linked()?.status, "done");
    assert.equal(f.detail(parent.id).status, "in_review");
    db.update(agents).set({ ownerUserId: createUser() }).where(eq(agents.id, target)).run();
    assert.equal(linked(), undefined);
  } finally {
    await f.close();
  }
});

test("Home resumes automatically from a pushed collaboration reply after yielding", async () => {
  const f = await fixture();
  const { collaborations } = await import("../db/schema.ts");
  const { saveConnection, dispatchCollaborations, drainCollaborationResults } =
    await import("../collaborations/service.ts");
  const { admitHomeInput, dispatchHome, drainHomeEvents } =
    await import("../services/home-events.ts");
  const target = createAgent({
    ownerUserId: f.userId,
    defaultModelRefId: db.select().from(agents).where(eq(agents.id, f.agentId)).get()!
      .defaultModelRefId,
  });
  setAgentWorkingDir(target, f.root);
  saveConnection(f.userId, f.agentId, {
    peerAgentId: target,
    direction: "outgoing",
    capabilities: { consult: true, createTask: false, queueTask: false },
  });
  f.provider.askPeer(target);
  try {
    const event = admitHomeInput(f.userId, f.agentId, {
      sourceKey: "ask-peer",
      prompt: { text: "Ask the peer" },
      origin: "web",
    });
    await dispatchHome(event.sessionId);
    await waitFor(
      () =>
        db.select().from(homeEvents).where(eq(homeEvents.id, event.id)).get()?.status === "done",
    );
    assert.equal(f.provider.requests.length, 1);
    await dispatchCollaborations();
    await waitFor(
      () =>
        db
          .select()
          .from(collaborations)
          .where(eq(collaborations.sourceSessionId, event.sessionId))
          .get()?.status === "answered",
    );
    await dispatchCollaborations();
    const pushed = db
      .select()
      .from(homeEvents)
      .where(eq(homeEvents.kind, "collaboration"))
      .all()
      .find((row) => row.sessionId === event.sessionId)!;
    assert.ok(
      pushed,
      "waiting Home receives an active continuation instead of only a passive notice",
    );
    await dispatchHome(event.sessionId);
    await waitFor(
      () =>
        db.select().from(homeEvents).where(eq(homeEvents.id, pushed.id)).get()?.status === "done",
    );
    assert.match(
      (await loadSession(event.sessionId))!.messages
        .filter((message) => message.role === "assistant")
        .map((message) => JSON.stringify(message))
        .join(""),
      /Combined peer evidence/,
    );
    await dispatchCollaborations();
    assert.equal(
      db
        .select()
        .from(homeEvents)
        .where(eq(homeEvents.kind, "collaboration"))
        .all()
        .filter((row) => row.sessionId === event.sessionId).length,
      1,
    );
  } finally {
    await f.close();
    await drainCollaborationResults();
    await drainHomeEvents();
  }
});
