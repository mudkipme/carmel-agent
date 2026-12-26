import type { BootstrapPayload, EditSessionMessageOptions } from "@/lib/api";
import { toSessionMetadata } from "@carmel-agent/shared";
import type {
  AgentConfig,
  AgentConfigCommand,
  ModelCatalog,
  ModelRef,
  ModelRefCommand,
  ProviderConfig,
  ProviderConfigCommand,
  Session,
  SessionConnection,
  SessionDraft,
  SessionMetadata,
  SessionPatch,
  SetupStatus,
  User,
} from "@carmel-agent/shared";

export type HarnessStatus = "idle" | "loading" | "ready" | "unauthenticated" | "setup" | "error";

export type HarnessState = {
  status: HarnessStatus;
  error?: string;
  authOptions?: SetupStatus;
  users: User[];
  activeUserId: string;
  agents: AgentConfig[];
  lastAgentId: string;
  lastPathByAgent: Record<string, string>;
  providerConfigs: ProviderConfig[];
  modelRefs: ModelRef[];
  modelCatalog: ModelCatalog;
  sessions: SessionMetadata[];
  sessionDetails: Record<string, Session>;
  bootstrap: () => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  loginWithProvider: () => Promise<void>;
  setup: (input: {
    username: string;
    password: string;
    email?: string;
    name?: string;
  }) => Promise<void>;
  logout: () => Promise<void>;
  updateAccount: (currentPassword: string, email: string, newPassword?: string) => Promise<void>;
  rememberAgent: (agentId: string) => void;
  rememberAgentPath: (userId: string, agentId: string, path: string) => void;
  moveHomeToSession: (agentId: string) => Promise<Session>;
  upsertUser: (user: User) => Promise<void>;
  upsertAgent: (agent: AgentConfig) => Promise<void>;
  createAgent: (draft?: Partial<AgentConfig>) => Promise<AgentConfig>;
  deleteAgent: (agentId: string) => Promise<void>;
  upsertProviderConfig: (providerConfig: ProviderConfig) => Promise<void>;
  deleteProviderConfig: (providerConfigId: string) => Promise<void>;
  upsertModelRef: (model: ModelRef) => Promise<ModelRef>;
  deleteModelRef: (modelRefId: string) => Promise<void>;
  createSession: (draft: SessionDraft) => Promise<Session>;
  importOpenWebuiSessions: (draft: SessionDraft & { source: unknown }) => Promise<Session[]>;
  updateSession: (sessionId: string, patch: SessionPatch) => Promise<void>;
  truncateSessionMessages: (
    sessionId: string,
    entryId: string,
    thinkingLevel?: Session["thinkingLevel"],
  ) => Promise<Session>;
  editSessionMessage: (
    sessionId: string,
    entryId: string,
    content: string,
    options?: EditSessionMessageOptions,
  ) => Promise<Session>;
  connectSession: (sessionId: string) => Promise<SessionConnection>;
  forkSession: (sessionId: string, entryId: string) => Promise<Session>;
  deleteSession: (sessionId: string) => Promise<void>;
  archiveSession: (sessionId: string) => Promise<void>;
  restoreSession: (sessionId: string) => Promise<void>;
  loadUnlistedSession: (sessionId: string) => Promise<void>;
  moveSessionToList: (sessionId: string) => Promise<void>;
};

export type HarnessPersistedState = Pick<HarnessState, "lastAgentId" | "lastPathByAgent">;

export const EMPTY_HARNESS_DATA = {
  users: [] as User[],
  activeUserId: "",
  agents: [] as AgentConfig[],
  lastAgentId: "",
  lastPathByAgent: {} as Record<string, string>,
  providerConfigs: [] as ProviderConfig[],
  modelRefs: [] as ModelRef[],
  modelCatalog: { providers: [] } as ModelCatalog,
  sessions: [] as SessionMetadata[],
  sessionDetails: {} as Record<string, Session>,
};

export const upsertById = <T extends { id: string }>(items: T[], saved: T) =>
  items.some((item) => item.id === saved.id)
    ? items.map((item) => (item.id === saved.id ? saved : item))
    : [...items, saved];

export function toAgentCommand(agent: AgentConfig): AgentConfigCommand {
  const { id: _id, ownerUserId: _o, createdAt: _c, updatedAt: _u, ...command } = agent;
  return {
    ...command,
    environmentId: command.environmentId || undefined,
    codemodeEnabled: command.codemodeEnabled ?? false,
    generativeUiEnabled: command.generativeUiEnabled ?? false,
    conversationMode: command.conversationMode ?? "home",
    mcpServers: command.mcpServers ?? [],
  };
}

export function toModelRefCommand(model: ModelRef): ModelRefCommand {
  const { id: _id, ownerUserId: _o, ...command } = model;
  return command;
}

export function toProviderConfigCommand(p: ProviderConfig): ProviderConfigCommand {
  return {
    label: p.label,
    provider: p.provider,
    authType: p.authType,
    apiKey: p.apiKey,
    baseUrl: p.baseUrl,
    api: p.api,
  };
}

export const isListedSession = (session: SessionMetadata) =>
  !session.home && !session.taskId && !session.issueId && !session.archivedAt;

export const canUserSeeAgent = (agent: AgentConfig, userId: string) =>
  agent.ownerUserId === userId || agent.shared;

export function cacheSession(state: HarnessState, session: Session) {
  return {
    sessions: state.sessions.map((item) =>
      item.id === session.id ? toSessionMetadata(session) : item,
    ),
    sessionDetails: { ...state.sessionDetails, [session.id]: session },
  };
}

export function resetState(
  patch: Pick<HarnessState, "status"> & Partial<Pick<HarnessState, "error">>,
  preserve?: HarnessPersistedState,
) {
  return {
    ...EMPTY_HARNESS_DATA,
    ...patch,
    lastAgentId: preserve?.lastAgentId ?? "",
    lastPathByAgent: preserve?.lastPathByAgent ?? {},
  };
}

export function resolveBootstrapState(
  payload: BootstrapPayload,
  current: Pick<HarnessState, "sessionDetails">,
) {
  const activeUserId = payload.users[0]?.id ?? "";
  return {
    ...payload,
    ...resolveSessionList(payload.sessions, { ...current, activeUserId }),
    agents: payload.agents.filter((agent) => canUserSeeAgent(agent, activeUserId)),
    activeUserId,
    status: "ready" as const,
  };
}

export function resolveSessionList(
  payload: SessionMetadata[],
  current: Pick<HarnessState, "sessionDetails" | "activeUserId">,
) {
  const { activeUserId } = current;
  const listed = payload.filter((session) => session.userId === activeUserId);
  const listedIds = new Set(listed.map((session) => session.id));
  const unlisted = Object.values(current.sessionDetails).filter(
    (s) => s.userId === activeUserId && !isListedSession(s) && !listedIds.has(s.id),
  );
  const sessions = [...listed, ...unlisted.map(toSessionMetadata)];
  const sessionDetails = Object.fromEntries(
    sessions.flatMap((metadata) => {
      const detail = current.sessionDetails[metadata.id];
      return detail ? [[metadata.id, { ...detail, ...metadata }] as const] : [];
    }),
  );
  return { sessions, sessionDetails };
}
