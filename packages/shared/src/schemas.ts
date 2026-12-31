import { z } from "zod";
import { OPENAI_COMPATIBLE_APIS } from "./models.ts";

const str = z.string();
const bool = z.boolean();
const num = z.number();
const int = z.number().int();
const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const noNul = (s = str, msg?: string) => s.refine((v) => !v.includes("\0"), msg);

export const emptyStringToUndefined = (value: unknown) => (value === "" ? undefined : value);
export const optionalStringSchema = z.preprocess(emptyStringToUndefined, str.optional());

export const agentIconSchema = z.enum([
  "bot",
  "sparkles",
  "orbit",
  "compass",
  "sprout",
  "sun",
  "moon",
  "rocket",
  "book",
  "code",
  "palette",
  "heart",
]);
export const agentColorSchema = z.enum(["blue", "green", "orange", "purple", "cyan", "pink"]);
export const agentConversationModeSchema = z.preprocess(
  (mode) => (mode === "sessions" ? "home" : mode),
  z.enum(["home", "sessions_only"]),
);
export const thinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export const modelInputSchema = z.array(z.enum(["text", "image"]));
export const imPlatformSchema = z.enum(["telegram", "feishu", "lark"]);
export const userRoleSchema = z.enum(["admin", "user"]);
export const taskScheduleKindSchema = z.enum(["cron", "interval", "once"]);
export const searchModeSchema = z.enum(["fast", "semantic", "deep"]);

const optNullableStr = str.nullable().optional();
export const thinkingLevelMapSchema = strict({
  off: optNullableStr,
  minimal: optNullableStr,
  low: optNullableStr,
  medium: optNullableStr,
  high: optNullableStr,
  xhigh: optNullableStr,
  max: optNullableStr,
});

export const promptTemplateSchema = z.object({ id: str, name: str, body: str });
export const agentMountSchema = z.object({
  source: str.min(1),
  target: optionalStringSchema,
  readOnly: bool.optional(),
});

export const agentSecretNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const reservedAgentSecretNames = new Set([
  "HOME",
  "PATH",
  "TERM",
  "LANG",
  "IFS",
  "ENV",
  "BASH_ENV",
  "BASHOPTS",
  "SHELLOPTS",
  "PS1",
  "PS2",
  "PS3",
  "PS4",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
]);

export function agentSecretNameError(name: string) {
  if (!name) return "A secret name is required.";
  if (name.length > 128) return "Secret names are limited to 128 characters.";
  if (!agentSecretNamePattern.test(name))
    return "Secret names must start with a letter or underscore and contain only letters, digits, and underscores.";
  if (reservedAgentSecretNames.has(name))
    return `${name} is set by the sandbox and cannot be used as a secret.`;
  return undefined;
}

export const agentSecretWriteSchema = strict({
  value: noNul(str.min(1).max(8192), {
    message: "Secret values cannot contain NUL bytes.",
  } as never),
});
export const apiKeyScopeSchema = z.enum([
  "models:use",
  "agents:read",
  "knowledge:read",
  "sessions:read",
  "agents:run",
  "tasks:read",
  "tasks:write",
]);
export type ApiKeyScope = z.infer<typeof apiKeyScopeSchema>;
export const apiKeyAccessSchema = strict({
  scopes: z.array(apiKeyScopeSchema).min(1),
  agentIds: z.array(str.min(1)),
});
export type ApiKeyAccess = z.infer<typeof apiKeyAccessSchema>;
export const apiKeyCreateSchema = strict({
  name: str.trim().min(1).max(100),
  access: apiKeyAccessSchema.optional(),
});
export const agentPermissionsSchema = z.object({
  read: bool,
  write: bool,
  edit: bool,
  bash: bool,
  network: bool,
});
export const imageContentSchema = z.object({ type: z.literal("image"), data: str, mimeType: str });

export const loginRequestSchema = strict({
  username: optionalStringSchema.transform((v) => v?.trim()),
  password: optionalStringSchema,
});
export const accountUpdateRequestSchema = strict({
  currentPassword: optionalStringSchema,
  email: str,
  newPassword: optionalStringSchema,
});
export const setupRequestSchema = strict({
  username: str,
  password: str,
  email: optionalStringSchema,
  name: optionalStringSchema,
});
export const createUserRequestSchema = strict({
  username: str,
  email: str,
  password: str,
  name: optionalStringSchema,
  role: userRoleSchema.optional(),
});
export const updateUserRoleRequestSchema = strict({ role: userRoleSchema });
export const adminPasswordResetRequestSchema = strict({ password: str });
export const userRequestSchema = strict({ name: str, fastTaskModelRefId: optionalStringSchema });

export const modelRefRequestSchema = strict({
  shared: bool.default(false),
  label: str,
  provider: str,
  providerConfigId: optionalStringSchema,
  modelId: str,
  api: optionalStringSchema,
  baseUrl: optionalStringSchema,
  contextWindow: num.finite().optional(),
  maxTokens: num.finite().optional(),
  reasoning: bool.optional(),
  input: modelInputSchema.optional(),
  thinkingLevelMap: thinkingLevelMapSchema.optional(),
});
export const providerConfigRequestSchema = strict({
  label: str,
  provider: str,
  authType: z.enum(["api_key", "oauth"]).optional(),
  apiKey: optionalStringSchema,
  baseUrl: optionalStringSchema,
  api: z.enum(OPENAI_COMPATIBLE_APIS).optional(),
});
export const oauthInputRequestSchema = strict({ value: optionalStringSchema });

const mcpServerBase = {
  id: str.regex(/^[A-Za-z0-9_-]{1,32}$/),
  enabled: bool.default(true),
  timeoutMs: int.min(1000).max(300_000).default(60_000),
  tools: z.array(str.min(1)).optional(),
};
const mcpStringMap = z.record(str.min(1), noNul());
export const agentMcpServerSchema = z.discriminatedUnion("transport", [
  strict({
    ...mcpServerBase,
    transport: z.literal("http"),
    url: z.url().refine((value) => {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
    }, "Use an HTTP(S) URL without embedded credentials."),
    headers: mcpStringMap.default({}),
  }),
  strict({
    ...mcpServerBase,
    transport: z.literal("stdio"),
    command: noNul(str.trim().min(1)),
    args: z.array(noNul()).default([]),
    env: mcpStringMap.default({}),
  }),
]);
export const agentMcpServersSchema = z
  .array(agentMcpServerSchema)
  .max(20)
  .superRefine((servers, ctx) => {
    const ids = new Set<string>();
    servers.forEach((server, index) => {
      if (ids.has(server.id))
        ctx.addIssue({
          code: "custom",
          path: [index, "id"],
          message: "Server IDs must be unique.",
        });
      ids.add(server.id);
    });
  });

export const agentConfigRequestSchema = strict({
  shared: bool.default(false),
  name: str,
  icon: agentIconSchema.optional(),
  color: agentColorSchema.optional(),
  description: str,
  environmentId: optionalStringSchema,
  workingDir: str.trim().max(1000).default(""),
  systemPrompt: str,
  promptTemplates: z.array(promptTemplateSchema),
  permissions: agentPermissionsSchema,
  codemodeEnabled: bool.default(false),
  generativeUiEnabled: bool.default(false),
  conversationMode: agentConversationModeSchema.default("home"),
  mcpServers: agentMcpServersSchema.default([]),
  defaultModelRefId: str,
  defaultThinkingLevel: thinkingLevelSchema.default("off"),
});
export const environmentRequestSchema = strict({
  name: str.trim().min(1).max(100),
  mounts: z.array(agentMountSchema).default([]),
  network: bool.default(false),
});

export const agentTaskScheduleSchema = z.object({
  scheduleKind: taskScheduleKindSchema,
  scheduleValue: str.min(1),
  timezone: optionalStringSchema,
});
const agentTaskCommon = {
  name: str.min(1),
  prompt: str.min(1),
  modelRefId: optionalStringSchema,
  thinkingLevel: thinkingLevelSchema.optional(),
  status: z.enum(["active", "paused"]).optional(),
};
export const agentTaskCreateSchema = agentTaskScheduleSchema
  .extend({ notifyPlatform: imPlatformSchema.optional(), ...agentTaskCommon })
  .strict();
export const agentTaskPatchSchema = strict({
  notifyPlatform: imPlatformSchema.nullable().optional(),
  name: str.min(1).optional(),
  prompt: str.min(1).optional(),
  modelRefId: optionalStringSchema,
  thinkingLevel: thinkingLevelSchema.optional(),
  scheduleKind: taskScheduleKindSchema.optional(),
  scheduleValue: str.min(1).optional(),
  timezone: optionalStringSchema,
  status: z.enum(["active", "paused"]).optional(),
});

const issueBriefFields = {
  notifyPlatform: imPlatformSchema.optional(),
  title: str.trim().min(1).max(200),
  description: str.trim().max(40_000),
  criteria: z.array(str.trim().min(1).max(2_000)).max(50),
  priority: z.enum(["low", "normal", "high", "urgent"]),
};
export const issueCreateSchema = strict({
  ...issueBriefFields,
  criteria: issueBriefFields.criteria.optional(),
  priority: issueBriefFields.priority.optional(),
  status: z.enum(["backlog", "todo"]).optional(),
  queue: bool.optional(),
});
export const issuePatchSchema = z
  .object({ ...issueBriefFields, status: z.enum(["backlog", "todo"]).optional() })
  .partial()
  .strict();
export const issueRunSchema = strict({
  instructions: str.trim().max(20_000).optional(),
  modelRefId: optionalStringSchema,
  thinkingLevel: thinkingLevelSchema.optional(),
  fresh: bool.optional(),
});
export const issueQueueMoveSchema = strict({ direction: z.enum(["up", "down"]) });
export const issueNoteSchema = strict({ body: str.trim().min(1).max(20_000) });

export const messageReferenceSchema = z.discriminatedUnion("kind", [
  strict({ kind: z.literal("agent"), agentId: str.min(1).max(256), label: str.min(1).max(500) }),
  strict({ kind: z.literal("file"), path: str.min(1).max(4096) }),
  strict({ kind: z.literal("folder"), path: str.min(1).max(4096) }),
  strict({
    kind: z.literal("session"),
    sessionId: str.min(1).max(256),
    agentId: str.min(1).max(256),
    label: str.min(1).max(500),
  }),
]);

export const promptInputSchema = strict({
  text: str,
  images: z.array(imageContentSchema).optional(),
  references: z.array(messageReferenceSchema).max(10).optional(),
});
export const timezoneSchema = str
  .min(1)
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, "Use a valid IANA time zone, such as Asia/Singapore.");
export const agentRunRequestSchema = strict({
  sessionId: optionalStringSchema,
  modelRefId: optionalStringSchema,
  thinkingLevel: thinkingLevelSchema.optional(),
  promptInput: promptInputSchema.optional(),
  timezone: timezoneSchema.optional(),
});

const sessionDraftBase = {
  agentId: str,
  modelRefId: str,
  thinkingLevel: thinkingLevelSchema.optional(),
};
export const sessionDraftRequestSchema = strict({
  ...sessionDraftBase,
  title: optionalStringSchema,
});
export const sessionPatchRequestSchema = strict({
  title: str.optional(),
  modelRefId: str.optional(),
  thinkingLevel: thinkingLevelSchema.optional(),
  pinnedAt: num.finite().nullable().optional(),
  archivedAt: num.finite().nullable().optional(),
  taskId: z
    .null()
    .optional()
    .meta({ type: "string", nullable: true, enum: [null] }),
});
export const forkSessionRequestSchema = strict({ entryId: str.min(1) });
export const sessionTruncateRequestSchema = strict({
  entryId: str.min(1),
  thinkingLevel: thinkingLevelSchema.optional(),
});
export const sessionMessageEditRequestSchema = strict({
  content: str,
  truncate: bool.optional(),
  thinkingLevel: thinkingLevelSchema.optional(),
  removedImageIndexes: z.array(int.nonnegative()).optional(),
});
export const openWebuiImportRequestSchema = strict({ ...sessionDraftBase, source: z.unknown() });
export const fileContentRequestSchema = strict({
  path: optionalStringSchema,
  content: str.optional(),
});
export const createFileEntryRequestSchema = strict({
  path: optionalStringSchema,
  type: z.enum(["file", "directory"]).optional(),
});
export const renameFileEntryRequestSchema = strict({
  path: optionalStringSchema,
  newPath: optionalStringSchema,
});
export const fileBatchRequestSchema = strict({
  operation: z.enum(["delete", "move", "copy"]),
  paths: z.array(str.min(1)).min(1).max(500),
  destination: optionalStringSchema,
});

// Knowledge & Home memory schemas
export const knowledgeSettingsSchema = z.object({
  enabled: bool.default(false),
});
export const knowledgeEmbeddingProviderSchema = z.enum(["openai-compatible", "ollama"]);
export const knowledgeEmbeddingInputSchema = strict({
  provider: knowledgeEmbeddingProviderSchema,
  baseUrl: str.trim().max(2000).default(""),
  model: str.trim().min(1).max(200),
  apiKey: str.trim().max(2000).optional(),
});
export const knowledgeIgnorePatternsSchema = z
  .array(str.trim().min(1).max(200))
  .max(50)
  .default([]);
export const knowledgeSourceInputSchema = z.object({
  name: str.trim().min(1).max(120),
  path: str.trim().min(1).max(2000),
  description: str.trim().max(1000).default(""),
  ignorePatterns: knowledgeIgnorePatternsSchema,
});
export const knowledgeSourcePreviewRequestSchema = strict({
  path: str.trim().min(1).max(2000),
  ignorePatterns: knowledgeIgnorePatternsSchema,
});
export const knowledgeSearchSchema = z.object({
  query: str.trim().min(1).max(2000),
  mode: searchModeSchema.default("fast"),
  sourceId: str.max(100).optional(),
  limit: int.min(1).max(20).default(8),
});
export const knowledgeReadSchema = z.object({
  sourceId: str.min(1).max(100),
  path: str.min(1).max(2000),
  fromLine: int.min(1).max(1_000_000).default(1),
  maxLines: int.min(1).max(300).default(100),
});

export const homeMemoryModeSchema = z.enum(["off", "manual", "automatic"]);
export const homeMemoryKindSchema = z.enum(["preference", "fact", "decision"]);
export const homeMemoryPlacementSchema = z.enum(["core", "topic"]);
export const homeMemoryAliasesSchema = z.array(str.trim().min(1).max(40)).max(12);
const homeMemoryRaw = {
  content: str.trim().min(1).max(20_000),
  title: str.trim().max(200),
  scope: str.trim().max(120),
  kind: homeMemoryKindSchema,
  placement: homeMemoryPlacementSchema,
  aliases: homeMemoryAliasesSchema,
  expiresAt: int.positive().nullable(),
  aboutUser: bool.optional(),
};
export const homeMemoryInputSchema = strict({
  content: homeMemoryRaw.content,
  title: homeMemoryRaw.title.default(""),
  scope: homeMemoryRaw.scope.default(""),
  kind: homeMemoryRaw.kind.default("fact"),
  placement: homeMemoryRaw.placement.default("topic"),
  aliases: homeMemoryRaw.aliases.default([]),
  expiresAt: homeMemoryRaw.expiresAt.default(null),
  aboutUser: homeMemoryRaw.aboutUser,
});
export const homeMemoryPatchSchema = z
  .object(homeMemoryRaw)
  .partial()
  .extend({ expectedRevision: int.positive(), pinned: bool.optional() })
  .strict();
export const homeMemoryTidySchema = strict({ dream: bool.optional() });
export const homeMemorySettingsSchema = strict({
  mode: homeMemoryModeSchema.optional(),
  crossSessionLearning: bool.optional(),
  retrieval: knowledgeSettingsSchema.optional(),
});
export const homeMemorySearchSchema = strict({
  query: str.trim().max(2000).default(""),
  mode: searchModeSchema.default("fast"),
});

// IM, Collaborations, User requests
export const imConnectSchema = strict({
  platform: imPlatformSchema,
  token: str.trim().min(1).max(512).optional(),
  appId: str.trim().min(1).max(256).optional(),
  appSecret: str.trim().min(1).max(512).optional(),
}).superRefine((value, ctx) => {
  if (value.platform === "telegram" ? !value.token : !value.appId || !value.appSecret)
    ctx.addIssue({ code: "custom", message: "Bot token or App ID and App Secret are required." });
});
export const imSettingsSchema = strict({
  enabled: bool.optional(),
  proactive: bool.optional(),
  notificationDefault: bool.optional(),
});
export const imQrBeginSchema = strict({ platform: z.enum(["feishu", "lark"]) });

export const collaborationGrantSchema = strict({
  consult: bool.default(false),
  createTask: bool.default(false),
  queueTask: bool.default(false),
});
export const collaborationConnectionSchema = strict({
  peerAgentId: str.min(1),
  direction: z.literal("outgoing"),
  capabilities: collaborationGrantSchema,
});

export const questionInputSchema = strict({
  question: str.trim().min(1).max(2000),
  options: z
    .array(
      strict({
        id: str.min(1).max(100),
        label: str.min(1).max(300),
        description: str.max(1000).optional(),
      }),
    )
    .max(7)
    .default([]),
  multiple: bool.default(false),
  allowFreeText: bool.default(true),
})
  .refine(
    (i) => new Set(i.options.map((o) => o.id)).size === i.options.length,
    "Option IDs must be unique.",
  )
  .refine(
    (i) => i.options.length > 0 || i.allowFreeText,
    "Provide options or allow a text answer.",
  );
export const secretRequestInputSchema = strict({
  name: str.refine(
    (name) => !agentSecretNameError(name),
    "Use a permitted environment variable name.",
  ),
  reason: str.trim().min(1).max(2000),
  replaceExisting: bool
    .default(false)
    .describe("Request a different credential for this session even when an agent default exists."),
});
export const questionAnswerSchema = strict({
  selected: z.array(str.min(1).max(100)).max(7).default([]),
  text: str.trim().max(12000).default(""),
});
export const secretAnswerSchema = strict({
  value: noNul(str.min(1).max(65536), "Invalid secret value."),
});

export type AgentIcon = z.infer<typeof agentIconSchema>;
export type AgentColor = z.infer<typeof agentColorSchema>;
export type ImPlatform = z.infer<typeof imPlatformSchema>;
export type AgentMcpServer = z.infer<typeof agentMcpServerSchema>;
export type AgentTaskCreateCommand = z.infer<typeof agentTaskCreateSchema>;
export type AgentTaskPatchCommand = z.infer<typeof agentTaskPatchSchema>;
export type IssueCreateCommand = z.infer<typeof issueCreateSchema>;
export type IssuePatchCommand = z.infer<typeof issuePatchSchema>;
export type IssueRunCommand = z.infer<typeof issueRunSchema>;
export type MessageReference = z.infer<typeof messageReferenceSchema>;
export type AgentFileBatchCommand = z.infer<typeof fileBatchRequestSchema>;
export type AgentFileBatchOperation = AgentFileBatchCommand["operation"];
export type AgentMount = z.infer<typeof agentMountSchema>;
export type AgentSecretWriteCommand = z.infer<typeof agentSecretWriteSchema>;
export type ApiKeyCreateCommand = z.infer<typeof apiKeyCreateSchema>;
export type AgentPermissions = z.infer<typeof agentPermissionsSchema>;
export type AgentThinkingLevel = z.infer<typeof thinkingLevelSchema>;
export type PromptTemplate = z.infer<typeof promptTemplateSchema>;
export type PromptInput = z.infer<typeof promptInputSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type AccountUpdateRequest = z.infer<typeof accountUpdateRequestSchema>;
export type SetupRequest = z.infer<typeof setupRequestSchema>;
export type CreateUserRequest = z.infer<typeof createUserRequestSchema>;
export type UpdateUserRoleRequest = z.infer<typeof updateUserRoleRequestSchema>;
export type AdminPasswordResetRequest = z.infer<typeof adminPasswordResetRequestSchema>;
export type UserUpdateRequest = z.infer<typeof userRequestSchema>;
export type ModelRefCommand = z.infer<typeof modelRefRequestSchema>;
export type ProviderConfigCommand = z.infer<typeof providerConfigRequestSchema>;
export type AgentConfigCommand = z.infer<typeof agentConfigRequestSchema>;
export type EnvironmentCommand = z.infer<typeof environmentRequestSchema>;
export type AgentRunRequest = z.infer<typeof agentRunRequestSchema>;
export type SessionDraft = z.infer<typeof sessionDraftRequestSchema>;
export type SessionPatch = z.infer<typeof sessionPatchRequestSchema>;
export type OpenWebuiImportRequest = z.infer<typeof openWebuiImportRequestSchema>;
export type KnowledgeSettings = z.infer<typeof knowledgeSettingsSchema>;
export type KnowledgeEmbeddingProvider = z.infer<typeof knowledgeEmbeddingProviderSchema>;
export type KnowledgeEmbeddingInput = z.infer<typeof knowledgeEmbeddingInputSchema>;
export type KnowledgeSourceInput = z.input<typeof knowledgeSourceInputSchema>;
export type KnowledgeSourcePreviewRequest = z.input<typeof knowledgeSourcePreviewRequestSchema>;
export type KnowledgeSearchInput = z.input<typeof knowledgeSearchSchema>;
export type KnowledgeReadInput = z.input<typeof knowledgeReadSchema>;
export type HomeMemoryInput = z.input<typeof homeMemoryInputSchema>;
export type HomeMemoryPatch = z.input<typeof homeMemoryPatchSchema>;
export type HomeMemoryMode = z.infer<typeof homeMemoryModeSchema>;
export type HomeMemorySearchInput = z.input<typeof homeMemorySearchSchema>;
export type CollaborationGrant = z.infer<typeof collaborationGrantSchema>;
export type CollaborationConnection = z.infer<typeof collaborationConnectionSchema>;
export type QuestionInput = z.infer<typeof questionInputSchema>;
export type SecretRequestInput = z.infer<typeof secretRequestInputSchema>;
export type QuestionAnswer = z.infer<typeof questionAnswerSchema>;
