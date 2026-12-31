import { i18n } from "@lingui/core";
import { apiRoutes, type ApiOperations, type ApiSchemas } from "@carmel-agent/shared/api";
import type {
  KnowledgeEmbeddingInput,
  AgentFileEntry,
  GitChangeArea,
  OAuthLoginFlowState,
  PromptInput,
  Session,
  SessionConnection,
  UserMessageEditOptions,
} from "@carmel-agent/shared";
import { clientHost, type ApiTransport } from "./client-host.ts";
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
  if (clientHost.transport) return clientHost.transport.fetch(url, { ...init, headers });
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
  return new ApiError(
    readErrorMessage(await response.text().catch(() => "")) || fallback,
    response.status,
  );
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, init);
  if (!response.ok) throw await apiError(response);
  const result = (await response.json()) as T;
  if (init?.method && !["GET", "HEAD"].includes(init.method))
    queueMicrotask(() => updateConnection.refreshState(["sessions"]));
  return result;
}

type Op = keyof ApiOperations;
type Query = Record<string, string | number | boolean | readonly string[] | undefined>;
type Fields<O extends Op> = ([ApiOperations[O]["path"]] extends [never]
  ? unknown
  : { path: ApiOperations[O]["path"] }) &
  ([ApiOperations[O]["query"]] extends [never]
    ? unknown
    : object extends ApiOperations[O]["query"]
      ? { query?: ApiOperations[O]["query"] }
      : { query: ApiOperations[O]["query"] }) &
  ([ApiOperations[O]["body"]] extends [never] ? unknown : { body: ApiOperations[O]["body"] });
type CallOptions<O extends Op> = Fields<O> & Omit<RequestInit, "body" | "method">;
type Res<O extends Op> = Promise<ApiOperations[O]["response"]>;
type Body<O extends Op> = ApiOperations[O]["body"];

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

export function call<O extends Op>(
  operation: O,
  ...[options]: object extends Fields<O> ? [CallOptions<O>?] : [CallOptions<O>]
): Res<O> {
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

const rawCall = call as (op: Op, options?: Record<string, unknown>) => Promise<unknown>;
const op0 =
  <O extends Op>(op: O, extra?: RequestInit) =>
  (signal?: AbortSignal) =>
    rawCall(op, { signal, ...extra }) as Res<O>;
const opBody =
  <O extends Op>(op: O) =>
  (body: Body<O>) =>
    rawCall(op, { body }) as Res<O>;
const by1 =
  <O extends Op>(op: O, k: string, extra?: RequestInit) =>
  (v: string, signal?: AbortSignal) =>
    rawCall(op, { path: { [k]: v }, signal, ...extra }) as Res<O>;
const by1Body =
  <O extends Op>(op: O, k: string) =>
  (v: string, body: Body<O>, signal?: AbortSignal) =>
    rawCall(op, { path: { [k]: v }, body, signal }) as Res<O>;
const by1Field =
  <O extends Op, F extends keyof Body<O>>(op: O, k: string, field: F) =>
  (v: string, value: Body<O>[F]) =>
    rawCall(op, { path: { [k]: v }, body: { [field]: value } }) as Res<O>;
const by2 =
  <O extends Op>(op: O, k1: string, k2: string) =>
  (v1: string, v2: string, signal?: AbortSignal) =>
    rawCall(op, { path: { [k1]: v1, [k2]: v2 }, signal }) as Res<O>;
const by2Body =
  <O extends Op>(op: O, k1: string, k2: string) =>
  (v1: string, v2: string, body: Body<O>) =>
    rawCall(op, { path: { [k1]: v1, [k2]: v2 }, body }) as Res<O>;
const by2Field =
  <O extends Op, F extends keyof Body<O>>(
    op: O,
    k1: string,
    k2: string,
    field: F,
    extra?: RequestInit,
  ) =>
  (v1: string, v2: string, value: Body<O>[F]) =>
    rawCall(op, { path: { [k1]: v1, [k2]: v2 }, body: { [field]: value }, ...extra }) as Res<O>;

async function uploadThroughTransport(
  transport: ApiTransport,
  url: string,
  path: string,
  file: Blob,
  { signal, onProgress }: UploadOptions,
) {
  const response = await transport
    .fetch(url, {
      method: apiRoutes.uploadAgentFile.method,
      headers: { "content-type": "application/octet-stream" },
      body: file,
      signal,
      onUploadProgress: onProgress,
    })
    .catch(() => {
      throw new ApiError(
        signal?.aborted ? i18n._("Upload cancelled") : i18n._("Unable to upload {path}", { path }),
        0,
      );
    });
  if (!response.ok)
    throw await apiError(response, i18n._("Upload failed: {status}", { status: response.status }));
  return (await response.json()) as AgentFileEntry;
}

function uploadAgentFile(agentId: string, path: string, file: Blob, options: UploadOptions = {}) {
  const url = apiUrl(
    apiRoutes.uploadAgentFile.path,
    { id: agentId },
    { path, overwrite: options.overwrite || undefined },
  );
  if (clientHost.transport)
    return uploadThroughTransport(clientHost.transport, url, path, file, options);
  return new Promise<AgentFileEntry>((resolve, reject) => {
    if (options.signal?.aborted) return reject(new ApiError(i18n._("Upload cancelled"), 0));
    const xhr = new XMLHttpRequest();
    xhr.open(apiRoutes.uploadAgentFile.method, url);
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

const inFlightConnections = new Map<string, Promise<SessionConnection>>();

export function readSessionConnection(sessionId: string): Promise<SessionConnection> {
  const existing = inFlightConnections.get(sessionId);
  if (existing) return existing;
  const pending = api.getSessionConnection(sessionId);
  inFlightConnections.set(sessionId, pending);
  const clear = () => {
    if (inFlightConnections.get(sessionId) === pending) inFlightConnections.delete(sessionId);
  };
  pending.then(clear, clear);
  return pending;
}

export const api = {
  bootstrap: op0("getBootstrap"),
  login: (username: string, password: string) => call("login", { body: { username, password } }),
  logout: op0("logout"),
  setupStatus: op0("getAuthStatus"),
  exchangeOidcCode: opBody("exchangeOidcCode"),
  setup: opBody("setup"),
  listUsers: op0("listUsers"),
  createUser: opBody("createUser"),
  updateUserRole: by1Field("updateUserRole", "id", "role"),
  resetUserPassword: by1Field("resetUserPassword", "id", "password"),
  deleteUser: by1("deleteUser", "id"),
  updateAccount: (currentPassword: string, email: string, newPassword?: string) =>
    call("updateAccount", { body: { currentPassword, email, newPassword } }),
  listApiKeys: op0("listApiKeys"),
  createApiKey: opBody("createApiKey"),
  deleteApiKey: by1("deleteApiKey", "id"),
  upsertUser: by1Body("updateUserProfile", "id"),
  upsertModelRef: by1Body("upsertModel", "id"),
  deleteModelRef: by1("deleteModel", "id"),
  upsertProviderConfig: by1Body("upsertProviderConfig", "id"),
  deleteProviderConfig: by1("deleteProviderConfig", "id"),
  listProviderModels: (id: string, options: { refresh?: boolean } = {}) =>
    call("listProviderModels", { path: { id }, query: { refresh: options.refresh || undefined } }),
  getOAuthProviders: op0("listOAuthProviders"),
  startProviderOAuthLogin: by1("startProviderOAuth", "id") as (
    id: string,
  ) => Promise<OAuthLoginFlowState>,
  getOAuthLoginFlow: by1("getOAuthFlow", "id") as (id: string) => Promise<OAuthLoginFlowState>,
  submitOAuthLoginFlowInput: by1Field("submitOAuthInput", "id", "value") as (
    id: string,
    value: string,
  ) => Promise<OAuthLoginFlowState>,
  listEnvironments: op0("listEnvironments", { cache: "no-store" }),
  createEnvironment: opBody("createEnvironment"),
  updateEnvironment: by1Body("updateEnvironment", "id"),
  deleteEnvironment: by1("deleteEnvironment", "id"),
  listEnvironmentSecrets: by1("listEnvironmentSecrets", "environmentId"),
  environmentWorkspaceDotEnvStatus: (environmentId: string, agent: string) =>
    call("getEnvironmentWorkspaceDotEnvStatus", { path: { environmentId }, query: { agent } }),
  importEnvironmentWorkspaceDotEnv: (environmentId: string, agent: string) =>
    call("importEnvironmentWorkspaceDotEnv", { path: { environmentId }, query: { agent } }),
  writeEnvironmentSecret: by2Field("writeEnvironmentSecret", "environmentId", "name", "value"),
  deleteEnvironmentSecret: by2("deleteEnvironmentSecret", "environmentId", "name"),

  getCollaborators: by1("getCollaborators", "agentId"),
  getCollaborations: by1("getCollaborations", "agentId"),
  cancelCollaboration: by2("cancelCollaboration", "agentId", "id"),
  getCollaborationConnections: by1("getCollaborationConnections", "agentId"),
  saveCollaborationConnection: by1Body("saveCollaborationConnection", "agentId"),
  listImIntegrations: by1("listImIntegrations", "agentId"),
  listImSetups: by1("listImSetups", "agentId"),
  listImDeliveries: by1("listImDeliveries", "agentId"),
  connectIm: by1Body("connectIm", "agentId"),
  beginImQr: by1Field("beginImQr", "agentId", "platform"),
  cancelImSetup: by2("cancelImSetup", "agentId", "setupId"),
  updateIm: by2Body("updateIm", "agentId", "integrationId"),
  disconnectIm: by2("disconnectIm", "agentId", "integrationId"),
  browserStatus: by1("getAgentBrowserStatus", "id"),
  upsertAgent: by1Body("upsertAgent", "id"),
  getAgentSettings: by1("getAgentSettings", "id"),
  deleteAgent: by1("deleteAgent", "id"),
  testAgentMcpServer: by1Body("testAgentMcpServer", "id"),
  getAgentCommands: by1("getAgentCommands", "id"),
  listAgentFiles: (id: string, path = "", showHidden = false) =>
    call("listAgentFiles", { path: { id }, query: { path, showHidden } }),
  getAgentGitStatus: by1("getAgentGitStatus", "id"),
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
  batchAgentFiles: by1Body("batchAgentFileOperation", "id"),
  saveAgentFile: (id: string, path: string, content: string) =>
    call("putAgentFileContent", { path: { id }, body: { path, content } }),
  createAgentFileEntry: (id: string, path: string, type: AgentFileEntry["type"]) =>
    call("createAgentFile", { path: { id }, body: { path, type } }),
  renameAgentFileEntry: (id: string, path: string, newPath: string) =>
    call("renameAgentFile", { path: { id }, body: { path, newPath } }),
  listAgentTasks: by1("listAgentTasks", "agentId"),
  createAgentTask: by1Body("createAgentTask", "agentId"),
  updateAgentTask: by2Body("updateAgentTask", "agentId", "taskId"),
  deleteAgentTask: by2("deleteAgentTask", "agentId", "taskId"),
  runAgentTaskNow: by2("runAgentTask", "agentId", "taskId"),
  listAgentTaskRuns: by2("listAgentTaskRuns", "agentId", "taskId"),
  knowledge: by1("getKnowledge", "agentId"),
  knowledgeSettings: by1("getKnowledgeSettings", "agentId"),
  saveKnowledgeSettings: by1Body("saveKnowledgeSettings", "agentId"),
  addKnowledgeSource: by1Body("addKnowledgeSource", "agentId"),
  previewKnowledgeSource: by1Body("previewKnowledgeSource", "agentId"),
  deleteKnowledgeSource: by2("disconnectKnowledgeSource", "agentId", "sourceId"),
  searchKnowledge: by1Body("searchKnowledge", "agentId"),
  readKnowledge: by1Body("readKnowledge", "agentId"),
  refreshKnowledge: by1("refreshKnowledge", "agentId"),
  knowledgeEmbedding: (signal?: AbortSignal) => call("getKnowledgeEmbedding", { signal }),
  saveKnowledgeEmbedding: (body: KnowledgeEmbeddingInput) =>
    call("saveKnowledgeEmbedding", { body }),
  removeKnowledgeEmbedding: () => call("removeKnowledgeEmbedding"),

  answerQuestion: by2Body("answerUserQuestion", "id", "requestId"),
  provideRequestedSecret: by2Field("provideRequestedSecret", "id", "requestId", "value", {
    cache: "no-store",
  }),
  useRequestedSecret: by2("useRequestedSecret", "id", "requestId"),
  cancelUserRequest: by2("cancelUserRequest", "id", "requestId"),
  listSessionSecrets: by1("listSessionSecrets", "id", { cache: "no-store" }),
  promoteSessionSecret: by2("promoteSessionSecret", "id", "secretId"),
  demoteEnvironmentSecret: by2("demoteEnvironmentSecret", "id", "secretId"),
  revokeSessionSecret: by2("revokeSessionSecret", "id", "secretId"),
  searchSessions: (q: string, signal?: AbortSignal) =>
    call("searchSessions", { query: { q }, signal, cache: "no-store" }),
  listSessions: op0("listSessions"),
  runIssue: by2Body("runIssue", "agentId", "issueId"),
  addIssueNote: by2Field("addIssueNote", "agentId", "issueId", "body"),
  sendIssueUpdate: by2Field("sendIssueUpdate", "agentId", "issueId", "body"),
  removeIssueFromQueue: by2("removeIssueFromQueue", "agentId", "issueId"),
  moveQueuedIssue: by2Field("moveQueuedIssue", "agentId", "issueId", "direction"),
  acceptIssue: by2("acceptIssue", "agentId", "issueId"),
  reopenIssue: by2("reopenIssue", "agentId", "issueId"),
  listIssues: by1("listIssues", "agentId"),
  getIssue: by2("getIssue", "agentId", "issueId"),
  createIssue: by1Body("createIssue", "agentId"),
  updateIssue: by2Body("updateIssue", "agentId", "issueId"),
  interruptIssue: by2("interruptIssue", "agentId", "issueId"),
  adoptIssue: by2("adoptIssue", "agentId", "issueId"),
  cancelIssue: by2("cancelIssue", "agentId", "issueId"),
  deleteIssue: by2("deleteIssue", "agentId", "issueId"),
  sessionSubtasks: by1("getSessionHelpers", "id"),
  getSubtask: (id: string, helperId: number, before?: string, signal?: AbortSignal) =>
    call("getSessionHelper", {
      path: { id, helperId: String(helperId) },
      query: { before },
      signal,
    }),
  stopSubtask: (id: string, helperId: number) =>
    call("stopSessionHelper", { path: { id, helperId: String(helperId) } }),
  resumeSubtasks: by1("resumeSessionHelpers", "id"),
  homeSummaries: op0("listHomeSummaries"),
  readHome: by1Field("readAgentHome", "agentId", "readAt"),
  resumeHome: by1("resumeAgentHome", "agentId"),
  homeStatus: by1("getAgentHome", "agentId"),
  dismissHomeError: by2("dismissAgentHomeError", "agentId", "eventId"),
  stopHome: by1("stopAgentHome", "agentId"),
  ensureHome: by1("ensureAgentHome", "agentId"),
  resetHome: by1("resetAgentHome", "agentId"),
  clearHome: by1("clearAgentHome", "agentId"),
  moveHomeToSession: by1("moveHomeToSession", "agentId"),
  homeMemory: (agentId: string, q = "", offset = 0, signal?: AbortSignal) =>
    call("getHomeMemory", { path: { agentId }, query: { q, offset }, signal }),
  homeMemoryNotice: by1("getHomeMemoryNotice", "agentId"),
  setCrossSessionLearning: by1Field("setHomeMemorySettings", "agentId", "crossSessionLearning"),
  setHomeMemoryMode: by1Field("setHomeMemorySettings", "agentId", "mode"),
  setHomeMemoryRetrieval: by1Field("setHomeMemorySettings", "agentId", "retrieval"),
  searchHomeMemory: by1Body("searchHomeMemory", "agentId"),
  refreshHomeMemory: by1("refreshHomeMemoryIndex", "agentId"),
  tidyHomeMemory: (agentId: string, dream = false) =>
    call("tidyHomeMemory", { path: { agentId }, body: { dream } }),
  undoHomeMemoryUpkeep: by1("undoHomeMemoryUpkeep", "agentId"),
  saveHomeMemory: by1Body("createHomeMemory", "agentId"),
  editHomeMemory: by2Body("editHomeMemory", "agentId", "id"),
  forgetHomeMemory: (agentId: string, id: string, revision: number, preventLearning = true) =>
    call("forgetHomeMemory", { path: { agentId, id }, query: { revision, preventLearning } }),
  clearHomeMemory: by1("clearHomeMemory", "agentId"),
  homeMemorySources: by2("getHomeMemorySources", "agentId", "id"),
  deleteHomeMemorySources: by2Body("deleteHomeMemorySources", "agentId", "id"),
  homeMemoryHistory: by2("getHomeMemoryHistory", "agentId", "id"),
  restoreHomeMemory: (agentId: string, id: string, revision: number, expectedRevision: number) =>
    call("restoreHomeMemory", { path: { agentId, id }, body: { revision, expectedRevision } }),
  getSessionHistory: (id: string, before: string, around?: string) =>
    call("readSessionHistory", { path: { id }, query: { before, around } }),
  createSession: opBody("createSession"),
  importOpenWebuiSessions: opBody("importOpenWebUISessions"),
  getSessionConnection: by1("getSessionConnection", "id"),
  listActiveSessions: by1("listActiveSessions", "id"),
  abortAgentRun: by1("abortAgentRun", "runId"),
  queueSessionInput: (
    id: string,
    promptInput: PromptInput,
    mode: "steer" | "followUp" = "followUp",
  ) => call("queueSessionInput", { path: { id }, body: { promptInput, mode } }),
  cancelQueuedSessionInput: by2("cancelQueuedSessionInput", "id", "itemId"),
  promoteQueuedSessionInput: by2("promoteQueuedSessionInput", "id", "itemId"),
  moveQueuedSessionInput: by2Field("moveQueuedSessionInput", "id", "itemId", "direction"),
  updateSession: by1Body("patchSession", "id"),
  abortSession: by1("abortSession", "id"),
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
  forkSession: by1Field("forkSession", "id", "entryId"),
  listArchivedSessions: by1("listArchivedSessions", "agentId"),
  deleteSession: by1("deleteSession", "id"),
  getSessionShare: by1("getSessionShare", "id"),
  shareSession: by1("shareSession", "id"),
  unshareSession: by1("unshareSession", "id"),
  getSharedConversation: by1("getSharedConversation", "token"),
};
