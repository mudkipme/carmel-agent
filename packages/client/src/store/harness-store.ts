import { i18n } from "@lingui/core";
import { apiRoutes } from "@carmel-agent/shared/api";
import { clampThinkingLevel } from "@carmel-agent/shared/pi";
import {
  resolveModelRef,
  toSessionMetadata,
  type AgentConfig,
  type Session,
} from "@carmel-agent/shared";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { ApiError, api, apiUrl, readSessionConnection, type BootstrapPayload } from "@/lib/api";
import { oidcErrorMessage, takeOidcErrorCode } from "@/lib/auth-errors";
import { clientHost } from "@/lib/client-host";
import { errorMessage } from "@/lib/errors";
import { createClientId } from "@/lib/id";
import { clearResourceCache } from "@/lib/resource-cache";
import {
  EMPTY_HARNESS_DATA,
  cacheSession,
  resetState,
  resolveBootstrapState,
  toAgentCommand,
  toModelRefCommand,
  toProviderConfigCommand,
  upsertById,
  type HarnessPersistedState,
  type HarnessState,
} from "@/store/harness-state";

function prependSessions(state: HarnessState, added: Session[], atEnd = false) {
  const ids = new Set(added.map((s) => s.id));
  const existing = state.sessions.filter((item) => !ids.has(item.id));
  const metas = added.map(toSessionMetadata);
  return {
    sessions: atEnd ? [...existing, ...metas] : [...metas, ...existing],
    sessionDetails: {
      ...state.sessionDetails,
      ...Object.fromEntries(added.map((s) => [s.id, s])),
    },
  };
}

function removeSession(state: HarnessState, sessionId: string) {
  const { [sessionId]: _removed, ...sessionDetails } = state.sessionDetails;
  const suffix = `/sessions/${sessionId}`;
  const lastPathByAgent = Object.fromEntries(
    Object.entries(state.lastPathByAgent).filter(([, path]) => !path.endsWith(suffix)),
  );
  return {
    sessions: state.sessions.filter((item) => item.id !== sessionId),
    sessionDetails,
    lastPathByAgent,
  };
}

export const useHarnessStore = create<HarnessState>()(
  persist<HarnessState, [], [], HarnessPersistedState>(
    (set, get) => {
      const authTransition = async (
        failStatus: "setup" | "unauthenticated",
        fallback: string,
        op: () => Promise<BootstrapPayload>,
      ) => {
        clearResourceCache();
        set({ status: "loading", error: undefined });
        try {
          set(resolveBootstrapState(await op(), get()));
        } catch (error) {
          set((state) => ({
            ...resetState({ status: failStatus }, state),
            error: errorMessage(error, fallback),
          }));
        }
      };

      const saveSession = async (op: () => Promise<Session>) => {
        const saved = await op();
        set((state) => cacheSession(state, saved));
        return saved;
      };

      const reloadBootstrap = async (op: () => Promise<BootstrapPayload>) => {
        const payload = await op();
        set((state) => resolveBootstrapState(payload, state));
      };

      return {
        status: "idle",
        ...EMPTY_HARNESS_DATA,
        bootstrap: async () => {
          set({ status: "loading", error: undefined });
          const oidcErrorCode = takeOidcErrorCode();
          try {
            set(resolveBootstrapState(await api.bootstrap(), get()));
          } catch (error) {
            if (error instanceof ApiError && error.status === 401) {
              clearResourceCache();
              const authOptions = await api.setupStatus().catch(() => undefined);
              set((state) => ({
                ...resetState(
                  { status: authOptions?.needsSetup ? "setup" : "unauthenticated" },
                  state,
                ),
                authOptions,
                error: oidcErrorCode
                  ? oidcErrorMessage(oidcErrorCode, authOptions?.oidc?.providerName)
                  : undefined,
              }));
              return;
            }
            set({
              status: "error",
              error: errorMessage(
                error,
                i18n._("Something went wrong while loading your workspace."),
              ),
            });
          }
        },
        setup: (input) => authTransition("setup", i18n._("Setup failed"), () => api.setup(input)),
        login: (username, password) =>
          authTransition("unauthenticated", i18n._("Login failed"), () =>
            api.login(username, password),
          ),
        loginWithProvider: async () => {
          if (!clientHost.signInWithProvider) {
            window.location.assign(apiUrl(apiRoutes.startOidcLogin.path));
            // The page is about to go away.
            return new Promise(() => {});
          }
          const status = get().status === "setup" ? "setup" : "unauthenticated";
          const result = await clientHost.signInWithProvider();
          if ("code" in result)
            await authTransition(status, i18n._("Login failed"), () =>
              api.exchangeOidcCode(result),
            );
          else
            set({
              error:
                result.error &&
                oidcErrorMessage(result.error, get().authOptions?.oidc?.providerName),
            });
        },
        logout: async () => {
          clearResourceCache();
          await api.logout();
          const authOptions = await api.setupStatus().catch(() => undefined);
          set((state) => ({ ...resetState({ status: "unauthenticated" }, state), authOptions }));
        },
        updateAccount: async (currentPassword, email, newPassword) => {
          const saved = await api.updateAccount(currentPassword, email, newPassword);
          set((state) => ({ users: upsertById(state.users, saved) }));
        },
        rememberAgent: (agentId) => {
          if (get().lastAgentId !== agentId) set({ lastAgentId: agentId });
        },
        rememberAgentPath: (userId, agentId, path) => {
          if (!userId || !agentId || !path) return;
          const key = `${userId}:${agentId}`;
          if (get().lastPathByAgent[key] === path) return;
          set((state) => ({
            lastPathByAgent: { ...state.lastPathByAgent, [key]: path },
          }));
        },
        moveHomeToSession: async (agentId) => {
          const session = await api.moveHomeToSession(agentId);
          set((state) => prependSessions(state, [session]));
          return session;
        },

        upsertUser: async (user) => {
          const saved = await api.upsertUser(user.id, {
            name: user.name,
            fastTaskModelRefId: user.fastTaskModelRefId,
          });
          set((state) => ({ users: upsertById(state.users, saved) }));
        },
        upsertAgent: async (agent) => {
          const saved = await api.upsertAgent(agent.id, toAgentCommand(agent));
          set((state) => ({ agents: upsertById(state.agents, saved) }));
        },
        createAgent: async (draft) => {
          const timestamp = Date.now();
          const defaultModelRefId = draft?.defaultModelRefId ?? get().modelRefs[0]?.id;
          if (!defaultModelRefId)
            throw new Error(i18n._("Create a model before creating an agent."));
          const defaultModelRef = get().modelRefs.find((model) => model.id === defaultModelRefId);
          const agent: AgentConfig = {
            id: createClientId("agent"),
            ownerUserId: draft?.ownerUserId ?? get().activeUserId,
            shared: draft?.shared ?? false,
            name: draft?.name ?? i18n._("New agent"),
            icon: draft?.icon ?? "bot",
            color: draft?.color,
            description: draft?.description ?? i18n._("Personal agent"),
            environmentId: draft?.environmentId ?? "",
            workingDir: draft?.workingDir ?? "",
            systemPrompt: draft?.systemPrompt ?? "You are a helpful agent.",
            promptTemplates: draft?.promptTemplates ?? [],
            permissions: draft?.permissions ?? {
              read: true,
              write: true,
              edit: true,
              bash: false,
              network: false,
            },
            codemodeEnabled: draft?.codemodeEnabled ?? false,
            generativeUiEnabled: draft?.generativeUiEnabled ?? false,
            conversationMode: draft?.conversationMode ?? "home",
            mcpServers: draft?.mcpServers ?? [],
            defaultModelRefId,
            defaultThinkingLevel: defaultModelRef
              ? clampThinkingLevel(
                  resolveModelRef(defaultModelRef),
                  draft?.defaultThinkingLevel ?? "off",
                )
              : "off",
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          const saved = await api.upsertAgent(agent.id, toAgentCommand(agent));
          set((state) => ({ agents: upsertById(state.agents, saved) }));
          return saved;
        },
        deleteAgent: async (agentId) => {
          await api.deleteAgent(agentId);
          set((state) => {
            const deletedIds = new Set(
              state.sessions.filter((s) => s.agentId === agentId).map((s) => s.id),
            );
            return {
              agents: state.agents.filter((item) => item.id !== agentId),
              sessions: state.sessions.filter((item) => item.agentId !== agentId),
              sessionDetails: Object.fromEntries(
                Object.entries(state.sessionDetails).filter(
                  ([id, detail]) => !deletedIds.has(id) && detail.agentId !== agentId,
                ),
              ),
              lastAgentId: state.lastAgentId === agentId ? "" : state.lastAgentId,
              lastPathByAgent: Object.fromEntries(
                Object.entries(state.lastPathByAgent).filter(
                  ([key]) => !key.endsWith(`:${agentId}`),
                ),
              ),
            };
          });
        },
        upsertProviderConfig: async (providerConfig) => {
          const saved = await api.upsertProviderConfig(
            providerConfig.id,
            toProviderConfigCommand(providerConfig),
          );
          set((state) => ({ providerConfigs: upsertById(state.providerConfigs, saved) }));
        },
        deleteProviderConfig: (id) => reloadBootstrap(() => api.deleteProviderConfig(id)),
        upsertModelRef: async (model) => {
          const firstLocalModel = clientHost.singleUser && !get().modelRefs.length;
          const saved = await api.upsertModelRef(model.id, toModelRefCommand(model));
          if (firstLocalModel) await reloadBootstrap(() => api.bootstrap());
          else set((state) => ({ modelRefs: upsertById(state.modelRefs, saved) }));
          return saved;
        },
        deleteModelRef: (id) => reloadBootstrap(() => api.deleteModelRef(id)),

        createSession: async (draft) => {
          const session = await api.createSession(draft);
          set((state) => prependSessions(state, [session]));
          return session;
        },
        importOpenWebuiSessions: async (draft) => {
          const imported = (await api.importOpenWebuiSessions(draft)).sessions;
          set((state) => prependSessions(state, imported));
          return imported;
        },
        updateSession: async (sessionId, patch) => {
          await saveSession(() => api.updateSession(sessionId, patch));
        },
        truncateSessionMessages: (sessionId, entryId, thinkingLevel) =>
          saveSession(() => api.truncateSessionMessages(sessionId, entryId, thinkingLevel)),
        editSessionMessage: (sessionId, entryId, content, options) =>
          saveSession(() => api.editSessionMessage(sessionId, entryId, content, options)),
        connectSession: async (sessionId) => {
          const connection = await readSessionConnection(sessionId);
          set((state) => cacheSession(state, connection.session));
          return connection;
        },
        forkSession: async (sessionId, entryId) => {
          const session = await api.forkSession(sessionId, entryId);
          set((state) => prependSessions(state, [session]));
          return session;
        },
        deleteSession: async (sessionId) => {
          await api.deleteSession(sessionId);
          set((state) => removeSession(state, sessionId));
        },
        archiveSession: async (sessionId) => {
          await api.updateSession(sessionId, { archivedAt: Date.now() });
          set((state) => removeSession(state, sessionId));
        },
        restoreSession: async (sessionId) => {
          const saved = await api.updateSession(sessionId, { archivedAt: null });
          set((state) => prependSessions(state, [saved]));
        },
        loadUnlistedSession: async (sessionId) => {
          const { session } = await readSessionConnection(sessionId);
          set((state) => prependSessions(state, [session], true));
        },
        moveSessionToList: async (sessionId) => {
          await saveSession(() => api.updateSession(sessionId, { taskId: null }));
        },
      };
    },
    {
      name: ["carmel-harness-ui", clientHost.storageScope].filter(Boolean).join(":"),
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        lastAgentId: state.lastAgentId,
        lastPathByAgent: state.lastPathByAgent,
      }),
      version: 4,
      migrate: (persisted) => {
        const stored = (persisted ?? {}) as Partial<HarnessPersistedState> & {
          activeAgentId?: string;
        };
        return {
          lastAgentId: stored.lastAgentId ?? stored.activeAgentId ?? "",
          lastPathByAgent: stored.lastPathByAgent ?? {},
        };
      },
    },
  ),
);
