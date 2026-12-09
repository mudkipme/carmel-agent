import { toSessionRow, type AgentThinkingLevel } from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { agents, sessions } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import type { AgentRunInput } from "../runtime/agent-runtime.ts";
import { resolveRunModel } from "./model-context.ts";

export type NewSession = {
  userId: string;
  agentId: string;
  modelRefId: string;
  thinkingLevel: AgentThinkingLevel;
  title: string;
  taskId?: string;
  issueId?: string;
};
export type PreparedSessionRun = Omit<AgentRunInput, "promptInput" | "sessionAddons">;

export function insertSession(fields: NewSession): typeof sessions.$inferSelect {
  const ts = now();
  return db
    .insert(sessions)
    .values(
      toSessionRow({ ...fields, id: id("session"), revision: 0, createdAt: ts, updatedAt: ts }),
    )
    .returning()
    .get()!;
}

export async function prepareSessionRun(options: {
  agent: typeof agents.$inferSelect;
  userId: string;
  modelRefId?: string;
  thinkingLevel?: AgentThinkingLevel;
  session: Pick<NewSession, "title" | "taskId" | "issueId">;
}): Promise<
  { ok: true; value: PreparedSessionRun } | { ok: false; reason: "not_found" | "no_auth" }
> {
  const { agent, userId } = options;
  const model = await resolveRunModel(
    userId,
    options.modelRefId ?? agent.defaultModelRefId,
    options.thinkingLevel ?? agent.defaultThinkingLevel ?? "off",
  );
  if (!model.ok) return model;
  const { modelRef, providerConfig, modelRuntime, thinkingLevel } = model.value;
  const session = insertSession({
    ...options.session,
    userId,
    agentId: agent.id,
    modelRefId: modelRef.id,
    thinkingLevel,
  });
  return {
    ok: true,
    value: { agent, session, modelRef, providerConfig, modelRuntime, thinkingLevel },
  };
}
