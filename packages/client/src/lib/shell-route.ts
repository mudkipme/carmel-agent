import type { AgentConfig, SessionMetadata } from "@carmel-agent/shared";
import { isWorkspaceView } from "./workspace-layout";

export type ContentView =
  | "chat"
  | "sessions"
  | "files"
  | "changes"
  | "terminal"
  | "browser"
  | "tasks"
  | "schedules"
  | "knowledge";

export type ShellRouteInput = {
  view: ContentView;
  routeAgentId?: string;
  routeSessionId?: string;
  agents: readonly AgentConfig[];
  lastAgentId?: string;
  routeSession?: SessionMetadata;
  routeSessionLookupDone: boolean;
  userId: string;
};

export type ShellRoute =
  | { kind: "redirect"; to: string }
  | { kind: "loading" }
  | { kind: "empty" }
  | { kind: "ready"; agent: AgentConfig; session?: SessionMetadata };

export function resolveShellRoute(input: ShellRouteInput): ShellRoute {
  const { agents, routeAgentId, routeSessionId } = input;
  if (!routeAgentId) {
    const landing = agents.find((a) => a.id === input.lastAgentId) ?? agents[0];
    return landing ? { kind: "redirect", to: `/agents/${landing.id}/home` } : { kind: "empty" };
  }
  const agent = agents.find((a) => a.id === routeAgentId);
  if (!agent) return { kind: "redirect", to: "/" };
  if (
    (input.view === "terminal" && !canOpenTerminal(agent, input.userId)) ||
    (input.view === "browser" && !agent.permissions.bash)
  )
    return { kind: "redirect", to: `/agents/${agent.id}/home` };
  if (input.view !== "chat") {
    const session = input.routeSession;
    return isWorkspaceView(input.view) &&
      session?.agentId === agent.id &&
      session.userId === input.userId
      ? { kind: "ready", agent, session }
      : { kind: "ready", agent };
  }
  if (!routeSessionId) return { kind: "ready", agent };
  const session = input.routeSession;
  if (!session)
    return input.routeSessionLookupDone
      ? { kind: "redirect", to: `/agents/${agent.id}/sessions` }
      : { kind: "loading" };
  if (session.agentId !== agent.id) {
    const owner = agents.find((a) => a.id === session.agentId);
    return { kind: "redirect", to: owner ? sessionPath(session) : `/agents/${agent.id}/home` };
  }
  return { kind: "ready", agent, session };
}

export const canOpenTerminal = (agent: AgentConfig, userId: string) =>
  agent.ownerUserId === userId && agent.permissions.bash;

export const sessionPath = (session: Pick<SessionMetadata, "agentId" | "id">) =>
  `/agents/${session.agentId}/sessions/${session.id}`;
