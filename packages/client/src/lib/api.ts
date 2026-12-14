import { i18n } from "@lingui/core";
import { apiRoutes, type ApiOperations, type ApiSchemas } from "@carmel-agent/shared/api";
import type {
  AgentConfigCommand,
  AgentFileBatchCommand,
  AgentFileEntry,
  AgentMcpServer,
  AgentTaskCreateCommand,
  AgentTaskPatchCommand,
  CollaborationConnection,
  CreateUserRequest,
  EnvironmentCommand,
  GitChangeArea,
  HomeMemoryInput,
  HomeMemoryMode,
  HomeMemoryPatch,
  HomeMemorySearchInput,
  ImPlatform,
  IssueCreateCommand,
  IssuePatchCommand,
  IssueRunCommand,
  KnowledgeReadInput,
  KnowledgeSearchInput,
  KnowledgeSettings,
  KnowledgeSourceInput,
  KnowledgeSourcePreviewRequest,
  ModelRefCommand,
  OAuthLoginFlowState,
  PromptInput,
  ProviderConfigCommand,
  QuestionAnswer,
  Session,
  SessionDraft,
  SessionPatch,
  UserMessageEditOptions,
  UserRole,
  UserUpdateRequest,
} from "@carmel-agent/shared";
import { updateConnection } from "./update-connection.ts";

export type EditSessionMessageOptions = UserMessageEditOptions & {
  truncate?: boolean;
  thinkingLevel?: Session["thinkingLevel"];
};
export type BootstrapPayload = ApiSchemas["BootstrapPayload"];
export type UploadOptions = {
  overwrite?: boolean;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
};

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return fetch(url, { ...init, credentials: "include", headers });
}

export function readErrorMessage(body: string) {
  if (!body) return "";
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    return typeof parsed.error === "string" ? parsed.error : body;
  } catch {
    return body;
  }
}

export async function apiError(
  response: Response,
  fallback = i18n._("Request failed: {status}", { status: response.status }),
) {
  const body = await response.text().catch(() => "");
  return new ApiError(readErrorMessage(body) || fallback, response.status);
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, init);
  if (!response.ok) throw await apiError(response);
  const result = (await response.json()) as T;
  if (init?.method && !["GET", "HEAD"].includes(init.method))
    queueMicrotask(() => updateConnection.refreshState(["sessions"]));
  return result;
}

type Operation = keyof ApiOperations;
type Query = Record<string, string | number | boolean | readonly string[] | undefined>;
type Fields<O extends Operation> = ([ApiOperations[O]["path"]] extends [never]
  ? unknown
  : { path: ApiOperations[O]["path"] }) &
  ([ApiOperations[O]["query"]] extends [never]
    ? unknown
    : object extends ApiOperations[O]["query"]
      ? { query?: ApiOperations[O]["query"] }
      : { query: ApiOperations[O]["query"] }) &
  ([ApiOperations[O]["body"]] extends [never] ? unknown : { body: ApiOperations[O]["body"] });
type CallOptions<O extends Operation> = Fields<O> & Omit<RequestInit, "body" | "method">;

export function apiUrl(path: string, params: Record<string, string> = {}, query: Query = {}) {
  const url = path.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(params[name]!));
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) search.append(name, item);
    else search.append(name, String(value));
  }
  return search.size ? `${url}?${search}` : url;
}

export function call<O extends Operation>(
  operation: O,
  ...[options]: object extends Fields<O> ? [CallOptions<O>?] : [CallOptions<O>]
): Promise<ApiOperations[O]["response"]> {
  const { path, query, body, ...init } = (options ?? {}) as {
    path?: Record<string, string>;
    query?: Query;
    body?: unknown;
  } & RequestInit;
  const route = apiRoutes[operation];
  return request(apiUrl(route.path, path, query), {
    ...init,
    method: route.method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function uploadAgentFile(agentId: string, path: string, file: Blob, options: UploadOptions = {}) {
  return new Promise<AgentFileEntry>((resolve, reject) => {
    if (options.signal?.aborted) return reject(new ApiError(i18n._("Upload cancelled"), 0));
    const xhr = new XMLHttpRequest();
    xhr.open(
      apiRoutes.uploadAgentFile.method,
      apiUrl(
        apiRoutes.uploadAgentFile.path,
        { id: agentId },
        { path, overwrite: options.overwrite || undefined },
      ),
    );
    xhr.withCredentials = true;
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable) options.onProgress?.(e.loaded / e.total);
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const entry = JSON.parse(xhr.responseText) as AgentFileEntry;
          options.onProgress?.(1);
          resolve(entry);
        } catch (error) {
          reject(error);
        }
        return;
      }
      reject(
        new ApiError(
          readErrorMessage(xhr.responseText) ||
            i18n._("Upload failed: {status}", { status: xhr.status }),
          xhr.status,
        ),
      );
    });
    xhr.addEventListener("error", () =>
      reject(new ApiError(i18n._("Unable to upload {path}", { path }), 0)),
    );
    xhr.addEventListener("abort", () => reject(new ApiError(i18n._("Upload cancelled"), 0)));
    const abort = () => xhr.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    xhr.addEventListener("loadend", () => options.signal?.removeEventListener("abort", abort), {
      once: true,
    });
    xhr.send(file);
  });
}

export const api = {
  // Auth, users, models, providers, environments
  bootstrap: () => call("getBootstrap"),
  login: (username: string, password: string) => call("login", { body: { username, password } }),
  logout: () => call("logout"),
  setupStatus: () => call("getAuthStatus"),
  setup: (body: { username: string; password: string; email?: string; name?: string }) =>
    call("setup", { body }),
  listUsers: () => call("listUsers"),
  createUser: (body: CreateUserRequest) => call("createUser", { body }),
  updateUserRole: (id: string, role: UserRole) =>
    call("updateUserRole", { path: { id }, body: { role } }),
  resetUserPassword: (id: string, password: string) =>
    call("resetUserPassword", { path: { id }, body: { password } }),
  deleteUser: (id: string) => call("deleteUser", { path: { id } }),
  updateAccount: (currentPassword: string, email: string, newPassword?: string) =>
    call("updateAccount", { body: { currentPassword, email, newPassword } }),
  listApiKeys: () => call("listApiKeys"),
  createApiKey: (name: string) => call("createApiKey", { body: { name } }),
  deleteApiKey: (id: string) => call("deleteApiKey", { path: { id } }),
  upsertUser: (id: string, body: UserUpdateRequest) =>
    call("updateUserProfile", { path: { id }, body }),
  upsertModelRef: (id: string, body: ModelRefCommand) =>
    call("upsertModel", { path: { id }, body }),
  deleteModelRef: (id: string) => call("deleteModel", { path: { id } }),
  upsertProviderConfig: (id: string, body: ProviderConfigCommand) =>
    call("upsertProviderConfig", { path: { id }, body }),
  deleteProviderConfig: (id: string) => call("deleteProviderConfig", { path: { id } }),
  listProviderModels: (id: string, options: { refresh?: boolean } = {}) =>
    call("listProviderModels", { path: { id }, query: { refresh: options.refresh || undefined } }),
  getOAuthProviders: () => call("listOAuthProviders"),
  startProviderOAuthLogin: (id: string): Promise<OAuthLoginFlowState> =>
    call("startProviderOAuth", { path: { id } }),
  getOAuthLoginFlow: (id: string): Promise<OAuthLoginFlowState> =>
    call("getOAuthFlow", { path: { id } }),
  submitOAuthLoginFlowInput: (id: string, value: string): Promise<OAuthLoginFlowState> =>
    call("submitOAuthInput", { path: { id }, body: { value } }),
  listEnvironments: (signal?: AbortSignal) =>
    call("listEnvironments", { signal, cache: "no-store" }),
  createEnvironment: (body: EnvironmentCommand) => call("createEnvironment", { body }),
  updateEnvironment: (id: string, body: EnvironmentCommand) =>
    call("updateEnvironment", { path: { id }, body }),
  deleteEnvironment: (id: string) => call("deleteEnvironment", { path: { id } }),
  listEnvironmentSecrets: (environmentId: string) =>
    call("listEnvironmentSecrets", { path: { environmentId } }),
  environmentWorkspaceDotEnvStatus: (environmentId: string, agent: string) =>
    call("getEnvironmentWorkspaceDotEnvStatus", { path: { environmentId }, query: { agent } }),
  importEnvironmentWorkspaceDotEnv: (environmentId: string, agent: string) =>
    call("importEnvironmentWorkspaceDotEnv", { path: { environmentId }, query: { agent } }),
  writeEnvironmentSecret: (environmentId: string, name: string, value: string) =>
    call("writeEnvironmentSecret", { path: { environmentId, name }, body: { value } }),
  deleteEnvironmentSecret: (environmentId: string, name: string) =>
    call("deleteEnvironmentSecret", { path: { environmentId, name } }),

  // Agents, collaborations, IM, files, git, tasks, knowledge
  getCollaborators: (agentId: string, signal?: AbortSignal) =>
    call("getCollaborators", { path: { agentId }, signal }),
  getCollaborations: (agentId: string, signal?: AbortSignal) =>
    call("getCollaborations", { path: { agentId }, signal }),
  cancelCollaboration: (agentId: string, id: string) =>
    call("cancelCollaboration", { path: { agentId, id } }),
  getCollaborationConnections: (agentId: string) =>
    call("getCollaborationConnections", { path: { agentId } }),
  saveCollaborationConnection: (agentId: string, body: CollaborationConnection) =>
    call("saveCollaborationConnection", { path: { agentId }, body }),
  listImIntegrations: (agentId: string, signal?: AbortSignal) =>
    call("listImIntegrations", { path: { agentId }, signal }),
  listImSetups: (agentId: string, signal?: AbortSignal) =>
    call("listImSetups", { path: { agentId }, signal }),
  listImDeliveries: (agentId: string, signal?: AbortSignal) =>
    call("listImDeliveries", { path: { agentId }, signal }),
  connectIm: (
    agentId: string,
    body: { platform: ImPlatform; token?: string; appId?: string; appSecret?: string },
  ) => call("connectIm", { path: { agentId }, body }),
  beginImQr: (agentId: string, platform: "feishu" | "lark") =>
    call("beginImQr", { path: { agentId }, body: { platform } }),
  cancelImSetup: (agentId: string, setupId: string) =>
    call("cancelImSetup", { path: { agentId, setupId } }),
  updateIm: (
    agentId: string,
    integrationId: string,
    body: { enabled?: boolean; proactive?: boolean; notificationDefault?: boolean },
  ) => call("updateIm", { path: { agentId, integrationId }, body }),
  disconnectIm: (agentId: string, integrationId: string) =>
    call("disconnectIm", { path: { agentId, integrationId } }),
  browserStatus: (id: string, signal?: AbortSignal) =>
    call("getAgentBrowserStatus", { path: { id }, signal }),
  upsertAgent: (id: string, body: AgentConfigCommand) =>
    call("upsertAgent", { path: { id }, body }),
  getAgentSettings: (id: string) => call("getAgentSettings", { path: { id } }),
  deleteAgent: (id: string) => call("deleteAgent", { path: { id } }),
  testAgentMcpServer: (id: string, body: AgentMcpServer) =>
    call("testAgentMcpServer", { path: { id }, body }),
  getAgentCommands: (id: string) => call("getAgentCommands", { path: { id } }),
  listAgentFiles: (id: string, path = "", showHidden = false) =>
    call("listAgentFiles", { path: { id }, query: { path, showHidden } }),
  getAgentGitStatus: (id: string) => call("getAgentGitStatus", { path: { id } }),
  getAgentGitDiff: (
    id: string,
    change: { path: string; area: GitChangeArea; originalPath?: string },
  ) =>
    call("getAgentGitDiff", {
      path: { id },
      query: {
        path: change.path,
        area: change.area,
        ...(change.originalPath ? { originalPath: change.originalPath } : {}),
      },
    }),
  readAgentFile: (id: string, path: string) =>
    call("getAgentFileContent", { path: { id }, query: { path } }),
  getAgentFileRawUrl: (id: string, path: string) =>
    apiUrl(apiRoutes.getAgentFileImage.path, { id }, { path }),
  getAgentFileDownloadUrl: (id: string, paths: string[]) =>
    apiUrl(apiRoutes.downloadAgentFiles.path, { id }, { path: paths }),
  uploadAgentFile,
  batchAgentFiles: (id: string, body: AgentFileBatchCommand) =>
    call("batchAgentFileOperation", { path: { id }, body }),
  saveAgentFile: (id: string, path: string, content: string) =>
    call("putAgentFileContent", { path: { id }, body: { path, content } }),
  createAgentFileEntry: (id: string, path: string, type: AgentFileEntry["type"]) =>
    call("createAgentFile", { path: { id }, body: { path, type } }),
  renameAgentFileEntry: (id: string, path: string, newPath: string) =>
    call("renameAgentFile", { path: { id }, body: { path, newPath } }),
  listAgentTasks: (agentId: string, signal?: AbortSignal) =>
    call("listAgentTasks", { path: { agentId }, signal }),
  createAgentTask: (agentId: string, body: AgentTaskCreateCommand) =>
    call("createAgentTask", { path: { agentId }, body }),
  updateAgentTask: (agentId: string, taskId: string, body: AgentTaskPatchCommand) =>
    call("updateAgentTask", { path: { agentId, taskId }, body }),
  deleteAgentTask: (agentId: string, taskId: string) =>
    call("deleteAgentTask", { path: { agentId, taskId } }),
  runAgentTaskNow: (agentId: string, taskId: string) =>
    call("runAgentTask", { path: { agentId, taskId } }),
  listAgentTaskRuns: (agentId: string, taskId: string, signal?: AbortSignal) =>
    call("listAgentTaskRuns", { path: { agentId, taskId }, signal }),
  knowledge: (agentId: string, signal?: AbortSignal) =>
    call("getKnowledge", { path: { agentId }, signal }),
  knowledgeSettings: (agentId: string, signal?: AbortSignal) =>
    call("getKnowledgeSettings", { path: { agentId }, signal }),
  saveKnowledgeSettings: (agentId: string, body: KnowledgeSettings) =>
    call("saveKnowledgeSettings", { path: { agentId }, body }),
  addKnowledgeSource: (agentId: string, body: KnowledgeSourceInput) =>
    call("addKnowledgeSource", { path: { agentId }, body }),
  previewKnowledgeSource: (agentId: string, body: KnowledgeSourcePreviewRequest) =>
    call("previewKnowledgeSource", { path: { agentId }, body }),
  deleteKnowledgeSource: (agentId: string, sourceId: string) =>
    call("disconnectKnowledgeSource", { path: { agentId, sourceId } }),
  searchKnowledge: (agentId: string, body: KnowledgeSearchInput, signal?: AbortSignal) =>
    call("searchKnowledge", { path: { agentId }, body, signal }),
  readKnowledge: (agentId: string, body: KnowledgeReadInput, signal?: AbortSignal) =>
    call("readKnowledge", { path: { agentId }, body, signal }),
  refreshKnowledge: (agentId: string, embed = false, allowDownloads = false, deep = false) =>
    call("refreshKnowledge", { path: { agentId }, body: { embed, allowDownloads, deep } }),

  // User requests, issues, subtasks, home, memory, sessions
  answerQuestion: (id: string, requestId: string, body: QuestionAnswer) =>
    call("answerUserQuestion", { path: { id, requestId }, body }),
  provideRequestedSecret: (id: string, requestId: string, value: string) =>
    call("provideRequestedSecret", { path: { id, requestId }, body: { value }, cache: "no-store" }),
  useRequestedSecret: (id: string, requestId: string) =>
    call("useRequestedSecret", { path: { id, requestId } }),
  cancelUserRequest: (id: string, requestId: string) =>
    call("cancelUserRequest", { path: { id, requestId } }),
  listSessionSecrets: (id: string) =>
    call("listSessionSecrets", { path: { id }, cache: "no-store" }),
  promoteSessionSecret: (id: string, secretId: string) =>
    call("promoteSessionSecret", { path: { id, secretId } }),
  demoteEnvironmentSecret: (id: string, secretId: string) =>
    call("demoteEnvironmentSecret", { path: { id, secretId } }),
  revokeSessionSecret: (id: string, secretId: string) =>
    call("revokeSessionSecret", { path: { id, secretId } }),
  searchSessions: (q: string, signal?: AbortSignal) =>
    call("searchSessions", { query: { q }, signal, cache: "no-store" }),
  listSessions: (signal?: AbortSignal) => call("listSessions", { signal }),
  runIssue: (agentId: string, issueId: string, body: IssueRunCommand) =>
    call("runIssue", { path: { agentId, issueId }, body }),
  addIssueNote: (agentId: string, issueId: string, body: string) =>
    call("addIssueNote", { path: { agentId, issueId }, body: { body } }),
  sendIssueUpdate: (agentId: string, issueId: string, body: string) =>
    call("sendIssueUpdate", { path: { agentId, issueId }, body: { body } }),
  removeIssueFromQueue: (agentId: string, issueId: string) =>
    call("removeIssueFromQueue", { path: { agentId, issueId } }),
  moveQueuedIssue: (agentId: string, issueId: string, direction: "up" | "down") =>
    call("moveQueuedIssue", { path: { agentId, issueId }, body: { direction } }),
  acceptIssue: (agentId: string, issueId: string) =>
    call("acceptIssue", { path: { agentId, issueId } }),
  reopenIssue: (agentId: string, issueId: string) =>
    call("reopenIssue", { path: { agentId, issueId } }),
  listIssues: (agentId: string, signal?: AbortSignal) =>
    call("listIssues", { path: { agentId }, signal }),
  getIssue: (agentId: string, issueId: string, signal?: AbortSignal) =>
    call("getIssue", { path: { agentId, issueId }, signal }),
  createIssue: (agentId: string, body: IssueCreateCommand) =>
    call("createIssue", { path: { agentId }, body }),
  updateIssue: (agentId: string, issueId: string, body: IssuePatchCommand) =>
    call("updateIssue", { path: { agentId, issueId }, body }),
  interruptIssue: (agentId: string, issueId: string) =>
    call("interruptIssue", { path: { agentId, issueId } }),
  cancelIssue: (agentId: string, issueId: string) =>
    call("cancelIssue", { path: { agentId, issueId } }),
  deleteIssue: (agentId: string, issueId: string) =>
    call("deleteIssue", { path: { agentId, issueId } }),
  sessionSubtasks: (id: string, signal?: AbortSignal) =>
    call("getSessionHelpers", { path: { id }, signal }),
  getSubtask: (id: string, helperId: number, before?: string, signal?: AbortSignal) =>
    call("getSessionHelper", {
      path: { id, helperId: String(helperId) },
      query: { before },
      signal,
    }),
  stopSubtask: (id: string, helperId: number) =>
    call("stopSessionHelper", { path: { id, helperId: String(helperId) } }),
  resumeSubtasks: (id: string) => call("resumeSessionHelpers", { path: { id } }),
  homeSummaries: (signal?: AbortSignal) => call("listHomeSummaries", { signal }),
  readHome: (agentId: string, readAt: number) =>
    call("readAgentHome", { path: { agentId }, body: { readAt } }),
  resumeHome: (agentId: string) => call("resumeAgentHome", { path: { agentId } }),
  homeStatus: (agentId: string, signal?: AbortSignal) =>
    call("getAgentHome", { path: { agentId }, signal }),
  dismissHomeError: (agentId: string, eventId: string) =>
    call("dismissAgentHomeError", { path: { agentId, eventId } }),
  stopHome: (agentId: string) => call("stopAgentHome", { path: { agentId } }),
  ensureHome: (agentId: string) => call("ensureAgentHome", { path: { agentId } }),
  resetHome: (agentId: string) => call("resetAgentHome", { path: { agentId } }),
  clearHome: (agentId: string) => call("clearAgentHome", { path: { agentId } }),
  homeMemory: (agentId: string, q = "", offset = 0, signal?: AbortSignal) =>
    call("getHomeMemory", { path: { agentId }, query: { q, offset }, signal }),
  setHomeMemoryMode: (agentId: string, mode: HomeMemoryMode) =>
    call("setHomeMemorySettings", { path: { agentId }, body: { mode } }),
  setHomeMemoryRetrieval: (agentId: string, retrieval: KnowledgeSettings) =>
    call("setHomeMemorySettings", { path: { agentId }, body: { retrieval } }),
  searchHomeMemory: (agentId: string, body: HomeMemorySearchInput, signal?: AbortSignal) =>
    call("searchHomeMemory", { path: { agentId }, body, signal }),
  refreshHomeMemory: (agentId: string, embed = false, allowDownloads = false, deep = false) =>
    call("refreshHomeMemoryIndex", { path: { agentId }, body: { embed, allowDownloads, deep } }),
  tidyHomeMemory: (agentId: string, dream = false) =>
    call("tidyHomeMemory", { path: { agentId }, body: { dream } }),
  undoHomeMemoryUpkeep: (agentId: string) => call("undoHomeMemoryUpkeep", { path: { agentId } }),
  saveHomeMemory: (agentId: string, body: HomeMemoryInput) =>
    call("createHomeMemory", { path: { agentId }, body }),
  editHomeMemory: (agentId: string, id: string, body: HomeMemoryPatch) =>
    call("editHomeMemory", { path: { agentId, id }, body }),
  forgetHomeMemory: (agentId: string, id: string, revision: number, preventLearning = true) =>
    call("forgetHomeMemory", { path: { agentId, id }, query: { revision, preventLearning } }),
  clearHomeMemory: (agentId: string) => call("clearHomeMemory", { path: { agentId } }),
  homeMemoryHistory: (agentId: string, id: string) =>
    call("getHomeMemoryHistory", { path: { agentId, id } }),
  restoreHomeMemory: (agentId: string, id: string, revision: number, expectedRevision: number) =>
    call("restoreHomeMemory", { path: { agentId, id }, body: { revision, expectedRevision } }),
  getSessionHistory: (id: string, before: string, around?: string) =>
    call("readSessionHistory", { path: { id }, query: { before, around } }),
  createSession: (body: SessionDraft & { title?: string }) => call("createSession", { body }),
  importOpenWebuiSessions: (body: SessionDraft & { source: unknown }) =>
    call("importOpenWebUISessions", { body }),
  getSessionConnection: (id: string, signal?: AbortSignal) =>
    call("getSessionConnection", { path: { id }, signal }),
  listActiveSessions: (id: string, signal?: AbortSignal) =>
    call("listActiveSessions", { path: { id }, signal }),
  abortAgentRun: (runId: string) => call("abortAgentRun", { path: { runId } }),
  queueSessionInput: (
    id: string,
    promptInput: PromptInput,
    mode: "steer" | "followUp" = "followUp",
  ) => call("queueSessionInput", { path: { id }, body: { promptInput, mode } }),
  cancelQueuedSessionInput: (id: string, itemId: string) =>
    call("cancelQueuedSessionInput", { path: { id, itemId } }),
  promoteQueuedSessionInput: (id: string, itemId: string) =>
    call("promoteQueuedSessionInput", { path: { id, itemId } }),
  moveQueuedSessionInput: (id: string, itemId: string, direction: "up" | "down") =>
    call("moveQueuedSessionInput", { path: { id, itemId }, body: { direction } }),
  updateSession: (id: string, body: SessionPatch) => call("patchSession", { path: { id }, body }),
  abortSession: (id: string) => call("abortSession", { path: { id } }),
  truncateSessionMessages: (
    id: string,
    entryId: string,
    thinkingLevel?: Session["thinkingLevel"],
  ) => call("truncateSession", { path: { id }, body: { entryId, thinkingLevel } }),
  editSessionMessage: (
    id: string,
    entryId: string,
    content: string,
    options?: EditSessionMessageOptions,
  ) => call("editSessionMessage", { path: { id, entryId }, body: { content, ...options } }),
  forkSession: (id: string, entryId: string) =>
    call("forkSession", { path: { id }, body: { entryId } }),
  listArchivedSessions: (agentId: string) => call("listArchivedSessions", { path: { agentId } }),
  deleteSession: (id: string) => call("deleteSession", { path: { id } }),
  getSessionShare: (id: string) => call("getSessionShare", { path: { id } }),
  shareSession: (id: string) => call("shareSession", { path: { id } }),
  unshareSession: (id: string) => call("unshareSession", { path: { id } }),
  getSharedConversation: (token: string, signal?: AbortSignal) =>
    call("getSharedConversation", { path: { token }, signal }),
};
