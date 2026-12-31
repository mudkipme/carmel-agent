import { and, eq, inArray, or } from "drizzle-orm";
import type { CollaborationGrant } from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import {
  agents,
  collaborationConnections as connections,
  collaborations,
  issues,
  sessions,
} from "../db/schema.ts";
import { HttpError } from "../errors.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import { byId, findAll, findOne, updateRows } from "../services/db-helpers.ts";
import { abortAgentRun, getActiveAgentRunForSessionId } from "../runtime/run-stream.ts";

export type Collaboration = typeof collaborations.$inferSelect;
export type CollaborationOwner = { userId: string; agentId: string; sessionId: string };

export const collaborationDenied = () =>
  new HttpError("Collaboration is unavailable or not permitted.", 403);

export function authorizeCollaboration(
  userId: string,
  source: string,
  target: string,
  capability: keyof CollaborationGrant,
) {
  if (source === target || !readVisibleAgent(userId, source) || !readVisibleAgent(userId, target))
    throw collaborationDenied();
  const outgoing = findOne(
    connections,
    and(
      eq(connections.agentId, source),
      eq(connections.peerAgentId, target),
      eq(connections.direction, "outgoing"),
    ),
  );
  if (!outgoing?.capabilities[capability]) throw collaborationDenied();
}

export function assertCollaborationCapacity(sessionId: string) {
  const outstanding = findAll(
    collaborations,
    and(
      eq(collaborations.sourceSessionId, sessionId),
      inArray(collaborations.status, ["queued", "working"]),
    ),
  );
  if (outstanding.length >= 4)
    throw new HttpError(
      "Collect or cancel outstanding collaborations before starting more (maximum four).",
      403,
    );
}

export function requireCollaborationSource(owner: CollaborationOwner) {
  const session = byId(sessions, owner.sessionId);
  if (
    !session ||
    session.userId !== owner.userId ||
    session.agentId !== owner.agentId ||
    receiverCollaboration(session.id, session.issueId)
  )
    throw collaborationDenied();
  return session;
}

export function listCollaborators(owner: CollaborationOwner) {
  requireCollaborationSource(owner);
  return readCollaborators(owner.userId, owner.agentId);
}

export function readCollaborators(userId: string, agentId: string) {
  if (!readVisibleAgent(userId, agentId)) throw collaborationDenied();
  return db
    .select({
      agentId: agents.id,
      name: agents.name,
      description: agents.description,
      capabilities: connections.capabilities,
    })
    .from(connections)
    .innerJoin(agents, eq(agents.id, connections.peerAgentId))
    .where(
      and(
        eq(connections.agentId, agentId),
        eq(connections.direction, "outgoing"),
        or(eq(agents.ownerUserId, userId), eq(agents.shared, true)),
      ),
    )
    .all()
    .flatMap((row) => {
      if (row.agentId === agentId) return [];
      const capabilities = {
        consult: Boolean(row.capabilities.consult),
        createTask: Boolean(row.capabilities.createTask),
        queueTask: Boolean(row.capabilities.queueTask),
      };
      return Object.values(capabilities).some(Boolean) ? [{ ...row, capabilities }] : [];
    });
}

function resolveReceiverScope(sessionId: string, issueId?: string | null) {
  const session = sessionId ? byId(sessions, sessionId) : undefined;
  const issue = issueId ? byId(issues, issueId) : undefined;
  const scopeId = session?.collaborationId ?? issue?.collaborationId;
  const row = scopeId
    ? byId(collaborations, scopeId)
    : findOne(
        collaborations,
        or(
          eq(collaborations.targetSessionId, sessionId),
          ...(issueId ? [eq(collaborations.targetIssueId, issueId)] : []),
        ),
      );
  return { row, scoped: Boolean(scopeId) };
}

export const receiverCollaboration = (sessionId: string, issueId?: string | null) =>
  resolveReceiverScope(sessionId, issueId).row;

export function assertReceiverAccess(sessionId: string, issueId?: string | null) {
  const { row, scoped } = resolveReceiverScope(sessionId, issueId);
  if (!row) {
    if (scoped) throw collaborationDenied();
    return;
  }
  if (row.status === "cancelled" || row.status === "proposed") throw collaborationDenied();
  if (row.kind === "task") {
    authorizeCollaboration(row.userId, row.sourceAgentId, row.targetAgentId, "createTask");
    if (
      row.proposalAdopted &&
      readVisibleAgent(row.userId, row.targetAgentId)?.ownerUserId === row.userId
    )
      return;
  }
  authorizeCollaboration(
    row.userId,
    row.sourceAgentId,
    row.targetAgentId,
    row.kind === "consult" ? "consult" : "queueTask",
  );
}

export function cancelCollaborationRow(
  row: Collaboration,
  cancelTargetIssue?: (userId: string, agentId: string, issueId: string) => void,
) {
  updateRows(
    collaborations,
    { waiting: false, status: "cancelled" },
    eq(collaborations.id, row.id),
  );
  if (row.targetIssueId && cancelTargetIssue) {
    const target = byId(issues, row.targetIssueId);
    if (target && !["in_review", "done", "cancelled"].includes(target.status))
      cancelTargetIssue(row.userId, row.targetAgentId, row.targetIssueId);
  }
  const run = row.targetSessionId ? getActiveAgentRunForSessionId(row.targetSessionId) : undefined;
  if (run) abortAgentRun(row.userId, run.runId);
}

export function cancelSourceCollaborations(
  sessionId: string,
  cancelTargetIssue?: (userId: string, agentId: string, issueId: string) => void,
) {
  for (const row of findAll(
    collaborations,
    and(
      eq(collaborations.sourceSessionId, sessionId),
      inArray(collaborations.status, ["queued", "working"]),
    ),
  ))
    cancelCollaborationRow(row, cancelTargetIssue);
}
