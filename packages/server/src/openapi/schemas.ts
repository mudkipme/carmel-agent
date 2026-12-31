import { z } from "zod";
import * as S from "@carmel-agent/shared";

const str = z.string();
const num = z.number();
const int = z.number().int();
const bool = z.boolean();
const arr = <T extends z.ZodType>(s: T) => z.array(s);
const optArr = <T extends z.ZodType>(s: T) => arr(s).optional();
const optNull = <T extends z.ZodType>(s: T) => s.nullable().optional();
const ew = (s: string) => z.enum(s.split(" ") as [string, ...string[]]);
const id = <T extends z.ZodType>(name: string, s: T) => s.meta({ id: name });
const obj = <T extends z.ZodRawShape>(name: string, shape: T) => id(name, z.object(shape));
const strict = <T extends z.ZodRawShape>(name: string, shape: T) => id(name, z.strictObject(shape));
const rec = <T extends z.ZodRawShape>(shape: T) => z.object(shape);
const srec = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape);

const PRIM: Record<string, z.ZodType> = {
  s: str,
  "s?": str.optional(),
  "s!": str.nullable(),
  "s!?": str.nullable().optional(),
  n: num,
  "n?": num.optional(),
  "n!": num.nullable(),
  "n!?": num.nullable().optional(),
  i: int,
  "i?": int.optional(),
  "i!": int.nullable(),
  i0: int.min(0),
  i1: int.min(1),
  b: bool,
  "b?": bool.optional(),
  "s[]": arr(str),
  "s[]?": optArr(str),
};
const p = (spec: string): z.ZodRawShape =>
  Object.fromEntries(
    spec.split(" ").map((tok) => {
      const [name, kind = "s"] = tok.split(":");
      return [name!, PRIM[kind]!];
    }),
  );

const ts = p("createdAt:n updatedAt:n");
const gitArea = ew("staged unstaged untracked conflicted");
const toolStatus = ew("pending running sleeping waiting done");
const queueMode = z.enum(["steer", "followUp"]);
const memoryBody = {
  content: str.min(1).max(20000),
  title: str.max(200),
  scope: str.max(120),
  kind: S.homeMemoryKindSchema,
  placement: S.homeMemoryPlacementSchema,
  aliases: S.homeMemoryAliasesSchema,
  expiresAt: int.min(1).nullable(),
};

export const AccountRequestSchema = id("AccountRequest", S.accountUpdateRequestSchema);
export const McpServerSchema = id("McpServer", S.agentMcpServerSchema);
export const ThinkingLevelSchema = id("ThinkingLevel", S.thinkingLevelSchema);
export const AgentConfigSchema = strict("AgentConfig", {
  ...p("id ownerUserId shared:b name"),
  icon: S.agentIconSchema.optional(),
  color: S.agentColorSchema.optional(),
  ...p("description environmentId workingDir systemPrompt"),
  promptTemplates: arr(S.promptTemplateSchema),
  permissions: S.agentPermissionsSchema,
  codemodeEnabled: bool.meta({ default: false }).optional(),
  generativeUiEnabled: bool.meta({ default: false }).optional(),
  conversationMode: S.agentConversationModeSchema.meta({ default: "home" }).optional(),
  defaultModelRefId: str,
  mcpServers: arr(McpServerSchema).max(20).optional(),
  defaultThinkingLevel: ThinkingLevelSchema,
  ...ts,
});
export const AgentMountSchema = obj("AgentMount", {
  source: str.min(1),
  ...p("target:s? readOnly:b?"),
});
export const AgentRequestSchema = id("AgentRequest", S.agentConfigRequestSchema);
export const AgentRunRequestSchema = id("AgentRunRequest", S.agentRunRequestSchema);
export const AgentSecretRequestSchema = id("AgentSecretRequest", S.agentSecretWriteSchema);
export const AgentTaskSchema = obj("AgentTask", {
  ...p("id agentId userId name prompt modelRefId:s?"),
  thinkingLevel: ThinkingLevelSchema.optional(),
  scheduleKind: S.taskScheduleKindSchema,
  ...p("scheduleValue timezone:s?"),
  notifyPlatform: S.imPlatformSchema.optional(),
  status: ew("active paused completed disabled"),
  ...p("nextRunAt:n? lastRunAt:n?"),
  lastOutcome: ew("succeeded failed cancelled interrupted missed skipped").optional(),
  ...p("lastError:s?"),
  ...ts,
});
export const AgentTaskCreateRequestSchema = id("AgentTaskCreateRequest", S.agentTaskCreateSchema);
export const AgentTaskPatchRequestSchema = id("AgentTaskPatchRequest", S.agentTaskPatchSchema);
export const ApiKeySchema = strict("ApiKey", {
  ...p("id name prefix lastUsedAt:n? createdAt:n"),
  access: S.apiKeyAccessSchema.optional(),
});
export const ApiKeyCreateRequestSchema = id("ApiKeyCreateRequest", S.apiKeyCreateSchema);
export const ApiKeyCreatedSchema = id("ApiKeyCreated", ApiKeySchema.extend({ key: str }));
export const UserSchema = obj("User", {
  ...p("id username:s? name email"),
  role: S.userRoleSchema,
  ...p("fastTaskModelRefId:s? hasPassword:b?"),
});
export const ProviderConfigSchema = obj("ProviderConfig", {
  ...p("id userId label provider"),
  authType: ew("api_key oauth").optional(),
  ...p("hasApiKey:b? hasOAuth:b? baseUrl:s?"),
  api: z.enum(S.OPENAI_COMPATIBLE_APIS).optional(),
  ...ts,
});
export const ModelRefSchema = strict("ModelRef", {
  ...p(
    "id ownerUserId shared:b label provider providerConfigId:s? modelId api:s? baseUrl:s? contextWindow:n? maxTokens:n? reasoning:b?",
  ),
  input: S.modelInputSchema.optional(),
  thinkingLevelMap: z.record(str, str.nullable()).optional(),
});
export const SessionMetadataSchema = obj("SessionMetadata", {
  ...p("id title userId agentId modelRefId"),
  thinkingLevel: ThinkingLevelSchema,
  ...p("revision:i pinnedAt:n? archivedAt:n? taskId:s? issueId:s?"),
  ...ts,
  ...p("home:b?"),
});
export const BootstrapPayloadSchema = obj("BootstrapPayload", {
  users: arr(UserSchema),
  agents: arr(AgentConfigSchema),
  providerConfigs: arr(ProviderConfigSchema),
  modelRefs: arr(ModelRefSchema),
  modelCatalog: rec({}).meta({ "x-typescript-type": "Shared.ModelCatalog" }),
  sessions: arr(SessionMetadataSchema),
});
export const CreateUserRequestSchema = id("CreateUserRequest", S.createUserRequestSchema);
export const EnvironmentSchema = strict("Environment", {
  ...p("id ownerUserId name"),
  mounts: arr(AgentMountSchema),
  network: bool,
  agents: arr(srec(p("id name"))),
  ...ts,
});
export const EnvironmentRequestSchema = id("EnvironmentRequest", S.environmentRequestSchema);
export const EnvironmentSecretSchema = strict(
  "EnvironmentSecret",
  p("environmentId name updatedAt:n"),
);
export const ErrorSchema = obj("Error", { error: str });
export const FileBatchRequestSchema = id("FileBatchRequest", S.fileBatchRequestSchema);
export const FileBatchResultSchema = obj("FileBatchResult", {
  completed: arr(str),
  failed: arr(rec(p("path error"))),
});
export const FileContentSchema = obj("FileContent", p("path content updatedAt:n"));
export const FileContentRequestSchema = id("FileContentRequest", S.fileContentRequestSchema);
export const FileCreateRequestSchema = id("FileCreateRequest", S.createFileEntryRequestSchema);
export const FileEntrySchema = obj("FileEntry", {
  ...p("name path"),
  type: ew("file directory"),
  ...p("size:n? updatedAt:n hidden:b"),
});
export const FileListSchema = obj("FileList", { path: str, entries: arr(FileEntrySchema) });
export const FileRenameRequestSchema = id("FileRenameRequest", S.renameFileEntryRequestSchema);
export const ForkSessionRequestSchema = id("ForkSessionRequest", S.forkSessionRequestSchema);
export const GitChangeSchema = obj("GitChange", {
  ...p("path originalPath:s? workspacePath:s?"),
  area: gitArea,
  kind: ew("added modified deleted renamed copied type_changed untracked conflicted"),
});
export const GitDiffSideSchema = id(
  "GitDiffSide",
  z.discriminatedUnion("kind", [
    rec({ kind: z.literal("text"), text: str }),
    rec({ kind: z.literal("absent") }),
    rec({ kind: z.literal("binary") }),
    rec({ kind: z.literal("too_large"), bytes: int }),
  ]),
);
export const GitFileDiffSchema = obj("GitFileDiff", {
  ...p("path originalPath:s?"),
  area: gitArea,
  original: GitDiffSideSchema,
  modified: GitDiffSideSchema,
});
export const GitStatusSchema = id(
  "GitStatus",
  z.discriminatedUnion("repository", [
    rec({ repository: z.literal(false) }),
    rec({
      repository: z.literal(true),
      ...p("branch:s? head:s? ahead:i? behind:i?"),
      changes: arr(GitChangeSchema),
      truncated: bool,
    }),
  ]),
);
export const HomeMemorySchema = strict("HomeMemory", {
  ...memoryBody,
  ...p("aboutUser:b? hasSources:b? id revision:i1 pinned:b"),
  origin: ew("manual explicit automatic"),
  ...p("contributorId:s! sourceEventId:s! sourceEntryId:s! sourceQuote:s! createdAt:i updatedAt:i"),
});
export const KnowledgeSettingsSchema = id("KnowledgeSettings", S.knowledgeSettingsSchema);
export const KnowledgeStatusSchema = obj("KnowledgeStatus", {
  state: ew("disabled idle updating embedding ready error"),
  ...p("lastUpdatedAt:i! documents:i needsEmbedding:i error:s!"),
});
export const HomeMemoryTidyReportSchema = obj(
  "HomeMemoryTidyReport",
  p(
    "at:n expired:i duplicates:i superseded:i organized:i coalesced:i contradictionsChecked:b note:s!",
  ),
);
export const HomeMemoryDreamReportSchema = obj("HomeMemoryDreamReport", {
  ...p("at:n conversations:i"),
  learned: arr(rec(p("content scope"))),
  outdated: arr(rec(p("was now"))),
  ...p("ideas:s[] aboutMe:i note:s!"),
});
const upkeepRefs = {
  lastTidy: optNull(HomeMemoryTidyReportSchema),
  lastDream: optNull(HomeMemoryDreamReportSchema),
};
export const HomeMemoryCaptureReportSchema = obj("HomeMemoryCaptureReport", {
  ...p("at:n model:s!"),
  route: ew("tool text none"),
  ...p("stopReason candidates:i curated:i saved:i rejected:s[]"),
  changes: arr(rec(p("id revision:i1"))).optional(),
  usage: rec(p("input:n output:n totalTokens:n cost:n")).nullable(),
  error: str.nullable(),
  ...upkeepRefs,
  ...p("dreamedTo:n!? judgedCore:s[]?"),
});
export const HomeMemoryOverviewSchema = obj("HomeMemoryOverview", {
  mode: S.homeMemoryModeSchema,
  crossSessionLearning: bool,
  retrieval: KnowledgeSettingsSchema,
  indexStatus: KnowledgeStatusSchema,
  embeddingModel: str.nullable(),
  memories: arr(HomeMemorySchema),
  sharedMemories: optArr(HomeMemorySchema),
  ...p(
    "total:i0 coreIds:s[] coreLines:i0 coreBytes:i0 coreMaxLines:i coreMaxBytes:i lastCaptureAt:i!",
  ),
  lastCapture: HomeMemoryCaptureReportSchema.nullable(),
  ...upkeepRefs,
  ...p("canUndoUpkeep:b? error:s!"),
});
export const HomeMemoryRevisionSchema = obj("HomeMemoryRevision", {
  ...memoryBody,
  title: memoryBody.title.optional(),
  placement: memoryBody.placement.optional(),
  aliases: memoryBody.aliases.optional(),
  ...p("revision:i1 createdAt:i"),
});
export const HomeMemorySearchHitSchema = id(
  "HomeMemorySearchHit",
  rec(HomeMemorySchema.shape).and(rec({ match: rec(p("start:i0 end:i0")).optional() })),
);
export const ImConnectRequestSchema = id("ImConnectRequest", S.imConnectSchema);
export const ImDeliverySchema = strict("ImDelivery", {
  id: str,
  platform: S.imPlatformSchema,
  status: ew("pending sending sent failed cancelled uncertain"),
  ...p("error:s? createdAt:n"),
});
export const ImIntegrationSchema = strict("ImIntegration", {
  ...p("id agentId"),
  platform: S.imPlatformSchema,
  ...p("botId botName enabled:b proactive:b notificationDefault:b"),
  status: ew("connecting connected disabled error"),
  ...p("error:s? senderId sessionId:s? updatedAt:n"),
});
export const ImQrBeginRequestSchema = id("ImQrBeginRequest", S.imQrBeginSchema);
export const ImSettingsRequestSchema = id("ImSettingsRequest", S.imSettingsSchema);
export const ImSetupSchema = strict("ImSetup", {
  id: str,
  platform: S.imPlatformSchema,
  status: ew("authorizing pairing completed expired denied error cancelled"),
  ...p("expiresAt:n verificationUrl:s? qrDataUrl:s? pairCommand:s? botUrl:s? botName:s? error:s?"),
});
export const IssueSchema = strict("Issue", {
  ...p("id agentId userId sessionId:s? title description lastRunDetail:s? verdictSummary:s?"),
  criteria: arr(str.min(1).max(2000)).max(50),
  priority: ew("low normal high urgent"),
  status: ew(
    "proposed backlog todo queued in_progress waiting needs_input blocked in_review done cancelled",
  ),
  running: bool,
  lastRunOutcome: ew("succeeded failed cancelled interrupted").optional(),
  verdict: ew("done needs_input blocked waiting").optional(),
  ...p("closedAt:n?"),
  ...ts,
  ...p("queuePosition:n? queuedInstructions:s?"),
  notifyPlatform: S.imPlatformSchema.optional(),
});
export const IssueAttemptSchema = strict("IssueAttempt", {
  ...p("id issueId instructions brief sessionId:s! summary:s! evidence:s!"),
  outcome: ew("running succeeded failed cancelled interrupted"),
  ...p("createdAt:n finishedAt:n!"),
  snapshot: optNull(
    srec({
      ...p("capturedAt:n warning:s?"),
      files: arr(
        srec({
          path: str,
          change: ew("added modified deleted"),
          ...p("before:s! after:s! omitted:b?"),
        }),
      ),
    }),
  ),
});
export const IssueCreateRequestSchema = id("IssueCreateRequest", S.issueCreateSchema);
export const IssueNoteSchema = strict("IssueNote", {
  ...p("id issueId body"),
  kind: ew("note action result"),
  createdAt: num,
  delivery: optNull(ew("queued delivered not_delivered")),
  entryId: str.nullable().optional(),
});
export const IssueDetailSchema = id(
  "IssueDetail",
  IssueSchema.omit({ notifyPlatform: true }).extend({
    attempts: arr(IssueAttemptSchema),
    notes: arr(IssueNoteSchema),
    delegatedTasks: optArr(
      srec({
        ...p("id agentId agentName title running:b summary:s? evidence:s?"),
        status: IssueSchema.shape.status,
        lastRunOutcome: IssueSchema.shape.lastRunOutcome,
      }),
    ),
  }),
);
export const IssueNoteRequestSchema = id("IssueNoteRequest", S.issueNoteSchema);
export const IssuePatchRequestSchema = id("IssuePatchRequest", S.issuePatchSchema);
export const IssueQueueMoveRequestSchema = id("IssueQueueMoveRequest", S.issueQueueMoveSchema);
export const IssueRunRequestSchema = id("IssueRunRequest", S.issueRunSchema);
export const KnowledgeDocumentSchema = obj(
  "KnowledgeDocument",
  p("sourceId path title content revision fromLine:i totalLines:i citation"),
);
export const KnowledgeHitSchema = obj(
  "KnowledgeHit",
  p(
    "sourceId path title revision fromLine:i toLine:i? totalLines:i headingPath:s[]? citation excerpt score:n sourceName",
  ),
);
export const KnowledgeSourceSchema = obj(
  "KnowledgeSource",
  p("id agentId name path description ignorePatterns:s[] createdAt:i"),
);
export const KnowledgeSourcePreviewRequestSchema = id(
  "KnowledgeSourcePreviewRequest",
  S.knowledgeSourcePreviewRequestSchema,
);
export const KnowledgeSourcePreviewSampleSchema = obj(
  "KnowledgeSourcePreviewSample",
  p("path included:b reason rule:s?"),
);
export const KnowledgeSourcePreviewSchema = obj("KnowledgeSourcePreview", {
  ...p("included:i0 excluded:i0 truncated:b"),
  samples: arr(KnowledgeSourcePreviewSampleSchema),
});
export const KnowledgeOverviewSchema = obj("KnowledgeOverview", {
  embeddingModel: str.nullable(),
  settings: KnowledgeSettingsSchema,
  sources: arr(KnowledgeSourceSchema),
  status: KnowledgeStatusSchema,
});
export const KnowledgeEmbeddingSchema = obj("KnowledgeEmbedding", {
  endpoint: rec({
    provider: S.knowledgeEmbeddingProviderSchema,
    ...p("baseUrl model hasApiKey:b"),
  }).nullable(),
});
export const KnowledgeEmbeddingRequestSchema = id(
  "KnowledgeEmbeddingRequest",
  S.knowledgeEmbeddingInputSchema,
);
export const KnowledgeReadRequestSchema = id("KnowledgeReadRequest", S.knowledgeReadSchema);
export const KnowledgeSearchRequestSchema = id("KnowledgeSearchRequest", S.knowledgeSearchSchema);
export const KnowledgeSearchResultSchema = obj("KnowledgeSearchResult", {
  hits: arr(KnowledgeHitSchema),
  mode: S.searchModeSchema,
  ...p("warning:s? warnings:s[]?"),
  reasons: optArr(
    ew("semantic_fallback source_stale index_uninitialized embeddings_pending ignored_or_excluded"),
  ),
});
export const KnowledgeSourceRequestSchema = id(
  "KnowledgeSourceRequest",
  S.knowledgeSourceInputSchema,
);
export const LoginRequestSchema = id("LoginRequest", S.loginRequestSchema);
export const MessageEditRequestSchema = id("MessageEditRequest", S.sessionMessageEditRequestSchema);
export const ModelRequestSchema = id("ModelRequest", S.modelRefRequestSchema);
export const OAuthFlowSchema = obj("OAuthFlow", {
  ...p("id providerConfigId provider providerName"),
  status: ew("pending auth input success error"),
});
export const OAuthInputRequestSchema = id("OAuthInputRequest", S.oauthInputRequestSchema);
export const OKSchema = obj("OK", { ok: bool });
export const OpenWebUIImportRequestSchema = id(
  "OpenWebUIImportRequest",
  S.openWebuiImportRequestSchema,
);
export const PasswordResetRequestSchema = id(
  "PasswordResetRequest",
  S.adminPasswordResetRequestSchema,
);
export const ProviderModelSchema = obj("ProviderModel", p("id name"));
export const ProviderRequestSchema = id("ProviderRequest", S.providerConfigRequestSchema);
export const QuestionAnswerRequestSchema = id("QuestionAnswerRequest", S.questionAnswerSchema);
export const SecretAnswerRequestSchema = id("SecretAnswerRequest", S.secretAnswerSchema);
export const SessionSchema = id(
  "Session",
  SessionMetadataSchema.and(
    rec({
      messages: arr(rec({}).meta({ "x-typescript-type": "Pi.AgentMessage" })),
      ...p("messageEntryIds:s[] olderCursor:s? observedAt:n?"),
    }),
  ),
);
export const SessionShareSchema = strict("SessionShare", {
  token: str.describe("Public link: /share/{token}."),
  ...ts,
});
export const SharedConversationSchema = strict("SharedConversation", {
  ...p("title agentName sharedAt:n generativeUiEnabled:b"),
  messages: arr(
    srec({
      role: ew("user assistant"),
      text: str,
      skill: str.optional(),
      images: arr(srec(p("url mimeType"))),
    }),
  ),
});
export const SessionSecretSchema = strict("SessionSecret", {
  ...p("id name"),
  scope: ew("session agent"),
  updatedAt: int,
});
export const UserRequestSchema = strict("UserRequest", {
  ...p("id sessionId"),
  kind: ew("question secret"),
  status: ew("pending answered cancelled expired"),
  delivery: ew("pending submitted").nullable(),
  ...p("createdAt:i expiresAt:i"),
  question: rec({
    question: str,
    options: arr(rec(p("id label description:s?"))),
    ...p("multiple:b allowFreeText:b"),
  }).optional(),
  secret: rec(p("name reason replaceExisting:b")).optional(),
  answer: QuestionAnswerRequestSchema.optional(),
  credential: SessionSecretSchema.optional(),
});
export const QueuedInputItemSchema = obj("QueuedInputItem", {
  id: str,
  mode: queueMode,
  ...p("text imageCount:i? referenceCount:i?"),
});
export const SessionQueueInputRequestSchema = strict("SessionQueueInputRequest", {
  promptInput: S.promptInputSchema,
  mode: queueMode.default("followUp"),
});
export const SessionQueueMoveRequestSchema = strict("SessionQueueMoveRequest", {
  direction: z.enum(["up", "down"]),
});
export const SessionConnectionSchema = obj("SessionConnection", {
  session: SessionSchema,
  userRequests: optArr(UserRequestSchema),
  runProgress: rec({
    live: rec({
      run: rec({}).optional(),
      generation: rec({
        attempt: int.optional(),
        message: rec({}).optional(),
        retry: rec(p("at:n? error:s?")).optional(),
        deferred: rec(p("pollAt:n?")).optional(),
      }).optional(),
      tools: optArr(rec({ ...p("callId name"), status: toolStatus, ...p("output:s?") })),
      nestedTools: optArr(
        rec({ ...p("callId parentCallId name"), status: toolStatus, summary: rec({}).optional() }),
      ),
      compactions: optArr(rec({})),
      compactionFailure: rec({}).optional(),
      runFailure: rec({}).optional(),
    })
      .describe(
        "Pi Durable live state (`pi.live`). Clients render generation.message as the streaming reply, tools as the current round's tool calls, and nestedTools as calls made by running tools.",
      )
      .optional(),
    queuedInputs: optArr(QueuedInputItemSchema),
    errorMessage: str.optional(),
    contextPressure: rec({ level: ew("warning critical"), message: str }).optional(),
  })
    .describe(
      "Present while a run is active: the progress at activeRun.eventCursor. Apply later live_update ops from /api/updates to `live`.",
    )
    .meta({ "x-typescript-type": "Shared.RunProgress" })
    .optional(),
  pendingWork: bool.describe("Saved Durable work awaiting resume or stop.").optional(),
  activeRun: rec(p("runId sessionId eventCursor:i")).nullable(),
});
export const SessionDraftRequestSchema = id("SessionDraftRequest", S.sessionDraftRequestSchema);
export const SessionPatchRequestSchema = id("SessionPatchRequest", S.sessionPatchRequestSchema);
export const SessionSearchResultSchema = strict("SessionSearchResult", {
  ...p("sessionId agentId title"),
  entryId: str.describe("Present for message matches.").optional(),
  excerpt: str.describe("Message snippet; empty for title matches."),
  link: str.describe("Session path with an entry anchor for message matches."),
});
export const SessionTruncateRequestSchema = id(
  "SessionTruncateRequest",
  S.sessionTruncateRequestSchema,
);
export const SetupRequestSchema = id("SetupRequest", S.setupRequestSchema);
export const SetupStatusSchema = obj("SetupStatus", {
  ...p("needsSetup:b passwordLogin:b"),
  oidc: rec({ providerName: str }).optional(),
});
export const OidcExchangeRequestSchema = obj("OidcExchangeRequest", {
  code: str.min(1),
  codeVerifier: str.min(43).max(128),
});
export const UserProfileRequestSchema = id("UserProfileRequest", S.userRequestSchema);
export const UserRoleRequestSchema = id("UserRoleRequest", S.updateUserRoleRequestSchema);
export const PromptInputSchema = id("PromptInput", S.promptInputSchema);
export const OAuthProviderSchema = obj("OAuthProvider", p("id name usesCallbackServer:b?"));
export const SessionImportResultSchema = obj("SessionImportResult", {
  sessions: arr(SessionSchema),
  skipped: int,
});
export const AgentTaskRunSchema = obj("AgentTaskRun", {
  ...p("id taskId scheduledFor:n startedAt:n finishedAt:n?"),
  outcome: ew("succeeded failed cancelled interrupted missed skipped running waiting"),
  ...p("detail:s? sessionId:s?"),
  deliveries: optArr(ImDeliverySchema),
});
export const AgentSlashCommandSchema = obj("AgentSlashCommand", {
  ...p("name description:s?"),
  source: ew("prompt skill"),
  ...p("commandText sourcePath:s? argumentHint:s?"),
});
export const CollaborationConnectionSchema = id(
  "CollaborationConnection",
  S.collaborationConnectionSchema,
);
export const CollaborationSummarySchema = obj("CollaborationSummary", {
  ...p(
    "id sourceAgentId targetAgentId sourceSessionId targetSessionId:s! sourceIssueId:s! targetIssueId:s!",
  ),
  kind: ew("consult task"),
  status: ew("proposed queued working answered failed cancelled"),
  ...p("request answer:s! createdAt:n"),
});
export const HomeSummarySchema = obj("HomeSummary", {
  ...p("agentId sessionId unread:b working:b needsAttention:b"),
  runningSessionIds: optArr(str),
  attentionSessionIds: optArr(str),
  tasksAttentionCount: int.min(0).optional(),
});
export const HomeStatusSchema = obj("HomeStatus", {
  home: rec(p("sessionId paused:b activityAt:n lastReadAt:n")).nullable(),
  deliveries: arr(rec(p("id status error:s!? eventId:s!?"))),
  events: arr(
    rec(
      p(
        "id requestId:s? status kind error:s!? createdAt:n preview:s? imageCount:i? referenceCount:i?",
      ),
    ),
  ),
});
export const HomeMemoryUpkeepSchema = obj("HomeMemoryUpkeep", {
  tidy: HomeMemoryTidyReportSchema,
  dream: HomeMemoryDreamReportSchema.nullable(),
});
export const CollaboratorSchema = obj("Collaborator", {
  ...p("agentId name description"),
  capabilities: S.collaborationGrantSchema,
});
export const HelperSummarySchema = obj("HelperSummary", {
  ...p("id:i name task background:b createdAt:n wakeAt:n deadline:n"),
  status: ew("working sleeping reporting done failed stopped"),
  ...p("answer:s?"),
});
