import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { initialize } from "../db/index.ts";
import { createSession, userMessage } from "../test-support.ts";
import {
  EntryIndex,
  closePiSession,
  displayId,
  displayEntries,
  messageDraft,
  openPiSession,
  readPiSessionBranch,
  readPiSessionMessageEntry,
  readPiSessionTitleMessages,
  rewritePiSessionMessage,
} from "./pi-session-storage.ts";
import { getUserRequestReceipt, type UserRequestReceiptMessage } from "@carmel-agent/shared";

initialize();
const ctx = BACKGROUND_CONTEXT;

test("concurrent opens share a Pi session until the last holder closes it", async () => {
  const { sessionId } = createSession();
  const [first, second] = await Promise.all([openPiSession(sessionId), openPiSession(sessionId)]);
  assert.ok(first === second);
  await closePiSession(first);
  assert.deepEqual(await readPiSessionBranch(second), []);
  await closePiSession(second);

  const reopened = await openPiSession(sessionId);
  try {
    assert.ok(reopened !== first);
  } finally {
    await closePiSession(reopened);
  }
});

test("receipt display survives storage round trips while native model input retains its instructions", async () => {
  const { sessionId } = createSession();
  const session = await openPiSession(sessionId);
  const receipt = {
    requestId: "test-request",
    kind: "secret" as const,
    status: "answered" as const,
    name: "GH_TOKEN",
    scope: "session" as const,
  };
  const context =
    "Response to request test-request:\nCredential GH_TOKEN is available. Use $GH_TOKEN in bash; never print its value.";
  try {
    const native = await session.conversation.commit(
      (tx) =>
        tx.appendEntry(session.conversation.id, {
          kind: "carmel.user-request-response",
          data: { carmelUserRequestReceipt: receipt },
          model: [{ role: "user", content: context, timestamp: Date.now() }],
        }),
      ctx,
    );
    const entry = displayEntries([native])[0]!;
    assert.equal(entry.type, "message");
    if (entry.type !== "message") return;
    assert.deepEqual(getUserRequestReceipt(entry.message), receipt);
    assert.match(
      String((entry.message as UserRequestReceiptMessage).content),
      /Credential provided/,
    );
    assert.doesNotMatch(
      String((entry.message as UserRequestReceiptMessage).content),
      /Response to request|never print/,
    );
    const draft = messageDraft(entry.message);
    assert.equal(draft.model?.[0]?.content, context);
    const rewritten = await session.conversation.commit(
      (tx) => tx.appendEntry(session.conversation.id, draft),
      ctx,
    );
    const projected = displayEntries([rewritten])[0]!;
    assert.equal(projected.type, "message");
    if (projected.type !== "message") return;
    assert.deepEqual(getUserRequestReceipt(projected.message), receipt);
  } finally {
    await closePiSession(session);
  }
});

test("stable public message IDs remain readable after reopen and edits give copied entries fresh IDs", async () => {
  const { sessionId } = createSession();
  const original = userMessage("Saved message");
  let session = await openPiSession(sessionId);
  try {
    await session.conversation.commit(async (tx) => {
      const first = await tx.appendEntry(session.conversation.id, {
        ...messageDraft(original),
        data: { carmelEntryId: "saved-link" },
      });
      const second = await tx.appendEntry(session.conversation.id, {
        ...messageDraft(userMessage("Suffix")),
        data: { carmelEntryId: "saved-suffix" },
      });
      const index = await tx.doc(EntryIndex);
      index[displayId(first)] = first.id;
      index[displayId(second)] = second.id;
    }, ctx);
    await closePiSession(session);
    session = await openPiSession(sessionId);
    assert.deepEqual(await readPiSessionMessageEntry(sessionId, "saved-link"), original);
    assert.deepEqual(
      (await readPiSessionBranch(session)).map((entry) => entry.id),
      ["saved-link", "saved-suffix"],
    );
    await rewritePiSessionMessage(sessionId, "saved-link", userMessage("Edited message"), false);
    assert.ok(
      (await readPiSessionBranch(session)).every((entry) => entry.id.startsWith("durable:")),
    );
    assert.deepEqual(
      await readPiSessionMessageEntry(sessionId, "saved-link"),
      original,
      "saved links retain the original entry",
    );
  } finally {
    await closePiSession(session);
  }
});

test("title sampling stops on the first page instead of reading the whole transcript", async (t) => {
  const { sessionId } = createSession();
  const session = await openPiSession(sessionId);
  const messages = Array.from({ length: 300 }, (_, index) =>
    index % 2 ? fauxAssistantMessage(`Answer ${index}`) : userMessage(`Question ${index}`),
  );
  try {
    await session.conversation.commit(async (tx) => {
      for (const message of messages)
        await tx.appendEntry(session.conversation.id, messageDraft(message));
    }, ctx);
    const entries = t.mock.method(session.conversation, "entries");
    assert.deepEqual(await readPiSessionTitleMessages(session), messages.slice(0, 4));
    assert.equal(entries.mock.callCount(), 1);
    assert.equal(entries.mock.calls[0]!.arguments[1], 100);
  } finally {
    await closePiSession(session);
  }
});

test("title sampling can find a later successful answer without retaining intervening errors", async (t) => {
  const { sessionId } = createSession();
  const session = await openPiSession(sessionId);
  const messages = [
    userMessage("Question"),
    ...Array.from({ length: 210 }, () =>
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Unavailable" }),
    ),
    fauxAssistantMessage("Finally answered."),
  ];
  try {
    await session.conversation.commit(async (tx) => {
      for (const message of messages)
        await tx.appendEntry(session.conversation.id, messageDraft(message));
    }, ctx);
    const entries = t.mock.method(session.conversation, "entries");
    assert.deepEqual(await readPiSessionTitleMessages(session), [
      ...messages.slice(0, 4),
      messages.at(-1),
    ]);
    assert.equal(entries.mock.callCount(), 3);
  } finally {
    await closePiSession(session);
  }
});
