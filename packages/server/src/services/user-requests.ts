import * as Shared from "@carmel-agent/shared";
import { and, asc, eq, lte } from "drizzle-orm";
import { createHash } from "node:crypto";
import { db } from "../db/index.ts";
import { environmentSecrets, userRequests as U } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { byId, findAll, findOne, insertRow, updateRows } from "./db-helpers.ts";
import {
  assertSessionOwner,
  findAvailableSecret,
  serializeCredential,
  storeSessionSecret,
} from "./environment-secrets.ts";

type RequestRecord = typeof U.$inferSelect;
type RequestCall = { sessionId: string; conversationId: string; callId: string };
const REQUEST_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

const callRequest = (ctx: RequestCall) =>
  findOne(
    U,
    and(
      eq(U.sessionId, ctx.sessionId),
      eq(U.conversationId, ctx.conversationId),
      eq(U.callId, ctx.callId),
    ),
  );
const expireRequests = (sessionId: string) =>
  updateRows(
    U,
    { status: "expired", delivery: "pending" },
    and(eq(U.sessionId, sessionId), eq(U.status, "pending"), lte(U.expiresAt, now())),
  );

export const findCallUserRequest = (ctx: RequestCall) => {
  const row = callRequest(ctx);
  return row ? serializeUserRequest(row) : undefined;
};

export function consumeCallUserRequest(ctx: RequestCall) {
  expireRequests(ctx.sessionId);
  const row = callRequest(ctx);
  if (!row) throw new Error("The user request for this call no longer exists.");
  const status = row.status === "pending" ? "expired" : row.status;
  updateRows(U, { status, delivery: "submitted" }, eq(U.id, row.id));
  return { id: row.id, ...formatRequestOutcome({ ...row, status, delivery: "submitted" }) };
}

export function cancelCallUserRequest(ctx: RequestCall) {
  const row = callRequest(ctx);
  if (row)
    updateRows(
      U,
      { status: row.status === "pending" ? "cancelled" : row.status, delivery: null },
      eq(U.id, row.id),
    );
}

export function createUserRequest(
  ctx: RequestCall,
  kind: "question" | "secret",
  input: Shared.QuestionInput | Shared.SecretRequestInput,
): Shared.UserRequest {
  const parsed = (
    kind === "question" ? Shared.questionInputSchema : Shared.secretRequestInputSchema
  ).parse(input);
  const id = createHash("sha256")
    .update(JSON.stringify([ctx.sessionId, ctx.conversationId, ctx.callId]))
    .digest("hex");
  const existing = byId(U, id);
  if (existing) return serializeUserRequest(existing);
  if (blockingUserRequest(ctx.sessionId))
    throw new HttpError("Answer the existing request before creating another.", 409);
  const createdAt = now();
  const row = {
    ...ctx,
    id,
    kind,
    input: parsed,
    status: "pending" as const,
    createdAt,
    expiresAt: createdAt + REQUEST_LIFETIME_MS,
  };
  insertRow(U, row);
  return serializeUserRequest({ ...row, answer: null, secretId: null, delivery: null });
}

export function readUserRequests(sessionId: string, conversationId?: string): Shared.UserRequest[] {
  expireRequests(sessionId);
  return findAll(
    U,
    and(
      eq(U.sessionId, sessionId),
      conversationId ? eq(U.conversationId, conversationId) : undefined,
    ),
    asc(U.createdAt),
  ).map(serializeUserRequest);
}

export function blockingUserRequest(sessionId: string) {
  expireRequests(sessionId);
  return findAll(U, eq(U.sessionId, sessionId), asc(U.createdAt)).find(
    (r) => r.status === "pending" || r.delivery === "pending",
  );
}

function transitionRequest(
  userId: string,
  sessionId: string,
  requestId: string,
  opts: {
    kind?: "question" | "secret";
    wrongKind?: string;
    idempotent: readonly RequestRecord["status"][];
    conflict: string;
  },
  patch: (row: RequestRecord) => Partial<RequestRecord>,
): Shared.UserRequest {
  assertSessionOwner(userId, sessionId);
  expireRequests(sessionId);
  const row = findOne(U, and(eq(U.id, requestId), eq(U.sessionId, sessionId)));
  if (!row) throw new HttpError("Request not found.", 404);
  if (opts.kind && row.kind !== opts.kind) throw new HttpError(opts.wrongKind ?? "", 400);
  if (opts.idempotent.includes(row.status)) return serializeUserRequest(row);
  if (row.status !== "pending") throw new HttpError(opts.conflict, 409);
  const changes = patch(row);
  updateRows(U, changes, eq(U.id, row.id));
  return serializeUserRequest({ ...row, ...changes });
}

const SECRET_OPTS = {
  kind: "secret" as const,
  wrongKind: "This is not a credential request.",
  idempotent: ["answered"] as const,
  conflict: "This request is no longer pending.",
};

export const answerQuestion = (
  userId: string,
  sessionId: string,
  requestId: string,
  body: unknown,
) =>
  transitionRequest(
    userId,
    sessionId,
    requestId,
    {
      kind: "question",
      wrongKind: "Use the credential form for this request.",
      idempotent: ["answered"],
      conflict: "This request is no longer pending.",
    },
    (row) => {
      const parsed = Shared.questionAnswerSchema.safeParse(body);
      if (!parsed.success) throw new HttpError("Invalid question answer.", 400);
      const answer = parsed.data;
      const input = row.input as Shared.QuestionInput;
      if (
        new Set(answer.selected).size !== answer.selected.length ||
        answer.selected.some((id) => !input.options.some((o) => o.id === id)) ||
        (!input.multiple && answer.selected.length > 1) ||
        (!input.allowFreeText && answer.text) ||
        (!answer.selected.length && !answer.text)
      )
        throw new HttpError("Choose an available option or enter an allowed answer.", 400);
      return { status: "answered", answer, delivery: "pending" };
    },
  );

export const answerSecretRequest = (
  userId: string,
  sessionId: string,
  requestId: string,
  value: string,
) =>
  db.transaction(() =>
    transitionRequest(userId, sessionId, requestId, SECRET_OPTS, (row) => ({
      status: "answered",
      secretId: storeSessionSecret(
        userId,
        sessionId,
        (row.input as Shared.SecretRequestInput).name,
        value,
      ).id,
      delivery: "pending",
    })),
  );

export const useAvailableSecret = (userId: string, sessionId: string, requestId: string) =>
  transitionRequest(userId, sessionId, requestId, SECRET_OPTS, (row) => {
    const cred = findAvailableSecret(sessionId, (row.input as Shared.SecretRequestInput).name);
    if (!cred) throw new HttpError("Credential not available.", 404);
    return { status: "answered", secretId: cred.id, delivery: "pending" };
  });

export const cancelUserRequest = (userId: string, sessionId: string, requestId: string) =>
  transitionRequest(
    userId,
    sessionId,
    requestId,
    { idempotent: ["cancelled", "expired"], conflict: "This request has already been answered." },
    () => ({ status: "cancelled", delivery: "pending" }),
  );

export function pendingUserReply(sessionId: string) {
  const row = blockingUserRequest(sessionId);
  if (!row || row.status === "pending") return undefined;
  const { text, receipt } = formatRequestOutcome(row);
  return {
    id: row.id,
    conversationId: row.conversationId,
    taskId: row.callId,
    status: row.status,
    requestId: `user-request:${row.id}`,
    receipt,
    text: `Response to request ${row.id}:\n${text}`,
  };
}

function formatRequestOutcome(row: RequestRecord): {
  text: string;
  receipt: Shared.UserRequestReceipt;
} {
  const secretName =
    row.kind === "secret" ? (row.input as Shared.SecretRequestInput).name : undefined;
  const cred = secretName ? findAvailableSecret(row.sessionId, secretName) : undefined;
  const qInput = row.kind === "question" ? (row.input as Shared.QuestionInput) : undefined;
  const text =
    row.status !== "answered"
      ? `The user ${row.status === "expired" ? "did not answer before this request expired" : "declined this request"}. Do not repeat it unless the user asks.`
      : secretName
        ? cred
          ? `Credential ${secretName} is available as an environment variable for this ${cred.scope}. Use $${secretName} in bash; never print, encode, or save its value. Secret reference: ${cred.id}.`
          : `Credential ${secretName} was revoked before continuation. Do not assume it is available.`
        : JSON.stringify({
            requestId: row.id,
            question: qInput!.question,
            selected: row.answer!.selected.map((id) => qInput!.options.find((o) => o.id === id)!),
            text: row.answer!.text,
          });
  const receipt: Shared.UserRequestReceipt = {
    requestId: row.id,
    kind: row.kind,
    status:
      row.status === "pending" || (row.status === "answered" && row.kind === "secret" && !cred)
        ? "unavailable"
        : row.status,
    ...(secretName
      ? { name: secretName, scope: cred?.scope }
      : {
          question: qInput!.question,
          answer: [
            ...(row.answer?.selected ?? []).map(
              (id) => qInput!.options.find((o) => o.id === id)?.label ?? id,
            ),
            row.answer?.text ?? "",
          ]
            .filter(Boolean)
            .join("\n"),
        }),
  };
  return { text, receipt };
}

export function legacyUserRequestReceipt(sessionId: string, text: string) {
  const requestId = /^Response to request ([a-f0-9]{64}):\n/.exec(text)?.[1];
  const row = requestId
    ? findOne(U, and(eq(U.id, requestId), eq(U.sessionId, sessionId)))
    : undefined;
  if (!row || row.status === "pending") return undefined;
  const { receipt } = formatRequestOutcome(row);
  if (row.kind === "secret" && row.status === "answered") {
    const m =
      /\nCredential ([A-Z_][A-Z0-9_]*) is available as an environment variable for this (session|agent)\./.exec(
        text,
      );
    receipt.status = m?.[1] === receipt.name ? "answered" : "unavailable";
    receipt.scope = m?.[2] as "session" | "agent" | undefined;
  }
  return receipt;
}

export const markUserReplySubmitted = (requestId: string) =>
  updateRows(U, { delivery: "submitted" }, eq(U.id, requestId));

function serializeUserRequest(row: RequestRecord): Shared.UserRequest {
  const cred = row.secretId ? byId(environmentSecrets, row.secretId) : undefined;
  return {
    id: row.id,
    sessionId: row.sessionId,
    kind: row.kind,
    ...(row.kind === "question"
      ? { question: row.input as Shared.QuestionInput }
      : { secret: row.input as Shared.SecretRequestInput }),
    status: row.status,
    ...(row.answer ? { answer: row.answer } : {}),
    ...(cred && (!cred.sessionId || cred.sessionId === row.sessionId)
      ? { credential: serializeCredential(cred) }
      : {}),
    delivery: row.delivery,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}
