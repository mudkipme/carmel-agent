import type { AgentConfig, AgentConversationMode, SessionMetadata } from "@carmel-agent/shared";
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
  homeView?: boolean;
  routeAgentId?: string;
  routeSessionId?: string;
  agents: readonly AgentConfig[];
  lastAgentId?: string;
  lastPathByAgent?: Readonly<Record<string, string>>;
  routeSession?: SessionMetadata;
  routeSessionLookupDone: boolean;
  userId: string;
};

export type ShellRoute =
  | { kind: "redirect"; to: string }
  | { kind: "loading" }
  | { kind: "empty" }
  | { kind: "ready"; agent: AgentConfig; session?: SessionMetadata };

export const agentConversationMode = (
  agent: Pick<AgentConfig, "conversationMode">,
): AgentConversationMode => agent.conversationMode ?? "home";

export const agentHasHome = (agent: Pick<AgentConfig, "conversationMode">) =>
  agentConversationMode(agent) !== "sessions_only";

export const agentIsSessionFirst = (agent: Pick<AgentConfig, "conversationMode">) =>
  agentConversationMode(agent) !== "home";

export const agentDefaultPath = (agent: Pick<AgentConfig, "id" | "conversationMode">) =>
  agentIsSessionFirst(agent) ? `/agents/${agent.id}/sessions/new` : `/agents/${agent.id}/home`;

export function agentLandingPath(
  agent: Pick<AgentConfig, "id" | "conversationMode">,
  rememberedPath?: string,
) {
  if (rememberedPath && rememberedPath.startsWith(`/agents/${agent.id}/`)) {
    if (rememberedPath === `/agents/${agent.id}/home` && !agentHasHome(agent))
      return agentDefaultPath(agent);
    return rememberedPath;
  }
  return agentDefaultPath(agent);
}

export function resolveShellRoute(input: ShellRouteInput): ShellRoute {
  const { agents, routeAgentId, routeSessionId } = input;
  if (!routeAgentId) {
    const landing = agents.find((a) => a.id === input.lastAgentId) ?? agents[0];
    return landing
      ? {
          kind: "redirect",
          to: agentLandingPath(landing, input.lastPathByAgent?.[`${input.userId}:${landing.id}`]),
        }
      : { kind: "empty" };
  }
  const agent = agents.find((a) => a.id === routeAgentId);
  if (!agent) return { kind: "redirect", to: "/" };
  if (input.homeView && !agentHasHome(agent))
    return { kind: "redirect", to: `/agents/${agent.id}/sessions/new` };
  if (
    (input.view === "terminal" && !canOpenTerminal(agent, input.userId)) ||
    (input.view === "browser" && !agent.permissions.bash)
  )
    return { kind: "redirect", to: agentDefaultPath(agent) };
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
    return { kind: "redirect", to: owner ? sessionPath(session) : agentDefaultPath(agent) };
  }
  return { kind: "ready", agent, session };
}

export const canOpenTerminal = (agent: AgentConfig, userId: string) =>
  agent.ownerUserId === userId && agent.permissions.bash;

export const sessionPath = (session: Pick<SessionMetadata, "agentId" | "id">) =>
  `/agents/${session.agentId}/sessions/${session.id}`;
