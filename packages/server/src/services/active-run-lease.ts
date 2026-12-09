import type { ActiveAgentRunSummary } from "@carmel-agent/shared";
import { eq, inArray } from "drizzle-orm";
import { agents, helperHosts, modelRefs, sessions } from "../db/schema.ts";
import { getActiveAgentRunForSessionId } from "../runtime/run-stream.ts";
import { columnValues, findOne } from "./db-helpers.ts";

export function readActiveRunLeaseForSession(sessionId: string) {
  const active = getActiveAgentRunForSessionId(sessionId);
  if (active) return active;
  if (findOne(helperHosts, eq(helperHosts.sessionId, sessionId)))
    return { runId: `helpers:${sessionId}`, sessionId, eventCursor: 0, background: true as const };
  return undefined;
}

const firstActive = (sessionIds: string[]) => {
  for (const id of sessionIds) {
    const run = readActiveRunLeaseForSession(id);
    if (run) return run;
  }
  return undefined;
};

export const readActiveRunLeaseForAgent = (agentId: string) =>
  firstActive(columnValues(sessions, sessions.id, eq(sessions.agentId, agentId)));

export function readActiveRunLeaseForEnvironment(environmentId: string) {
  const agentIds = columnValues(agents, agents.id, eq(agents.environmentId, environmentId));
  return agentIds.length
    ? firstActive(columnValues(sessions, sessions.id, inArray(sessions.agentId, agentIds)))
    : undefined;
}

export function readActiveRunLeaseForModels(modelIds: Iterable<string>) {
  const ids = [...modelIds];
  return ids.length
    ? firstActive(columnValues(sessions, sessions.id, inArray(sessions.modelRefId, ids)))
    : undefined;
}

export const readActiveRunLeaseForProviderConfig = (providerConfigId: string) =>
  readActiveRunLeaseForModels(
    columnValues(modelRefs, modelRefs.id, eq(modelRefs.providerConfigId, providerConfigId)),
  );

export const readActiveRunLeaseForUser = (userId: string) =>
  firstActive(columnValues(sessions, sessions.id, eq(sessions.userId, userId)));

export const activeRunLeaseConflict = (run: ActiveAgentRunSummary & { background?: boolean }) =>
  run.background
    ? {
        error:
          "Background helpers are using this session. Stop its helpers before making this change.",
      }
    : {
        error: "The affected session has an active agent run. Stop it before making this change.",
        activeRun: run,
      };
