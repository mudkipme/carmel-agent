export type { NestedToolSlot } from "@earendil-works/pi-durable";
export type { CodemodeToolDetails, CodemodeNestedCall } from "@earendil-works/pi-durable/codemode";
import type { ApiSchemas } from "./api.ts";
import type { CollaborationReply, HomeIssueUpdate } from "./messages.ts";
import type { ActiveAgentRunSummary, RunProgress } from "./realtime.ts";
import type { Session } from "./sessions.ts";

export * from "./messages.ts";
export * from "./models.ts";
export * from "./realtime.ts";
export * from "./schemas.ts";
export * from "./sessions.ts";

export type ChatAttachment = {
  id: string;
  type: "image" | "document";
  fileName: string;
  mimeType: string;
  size: number;
  content?: string;
  extractedText?: string;
  preview?: string;
  url?: string;
};

export type ArtifactMessage = {
  role: "artifact";
  action: "create" | "update" | "delete";
  filename: string;
  content?: string;
  title?: string;
  timestamp: string;
};

declare module "@earendil-works/pi-agent-core" {
  interface CustomAgentMessages {
    artifact: ArtifactMessage;
    homeNotice: {
      role: "homeNotice";
      text: string;
      timestamp: number;
      issue?: HomeIssueUpdate;
      collaboration?: CollaborationReply;
    };
  }
}

export type OidcLoginErrorCode =
  | "not_allowed"
  | "not_linked"
  | "ambiguous_account"
  | "already_linked"
  | "expired"
  | "denied"
  | "failed";

export type SessionConnection = {
  session: Session;
  activeRun: ActiveAgentRunSummary | null;
  runProgress?: RunProgress;
  pendingWork?: boolean;
  userRequests?: UserRequest[];
};

export type User = ApiSchemas["User"];
export type UserRole = User["role"];
export type SetupStatus = ApiSchemas["SetupStatus"];
export type ProviderConfig = ApiSchemas["ProviderConfig"] & { apiKey?: string };
export type OAuthProviderSummary = ApiSchemas["OAuthProvider"];
export type OAuthLoginFlowState = ApiSchemas["OAuthFlow"] & {
  auth?: { url: string; instructions?: string };
  prompt?: {
    kind: "prompt" | "manual_code" | "select";
    message: string;
    placeholder?: string;
    allowEmpty?: boolean;
    options?: Array<{ id: string; label: string }>;
    default?: string;
  };
  progress?: string;
  error?: string;
};
export type AgentConfig = Omit<
  ApiSchemas["AgentConfig"],
  "codemodeEnabled" | "generativeUiEnabled" | "conversationMode"
> & {
  codemodeEnabled?: boolean;
  generativeUiEnabled?: boolean;
  conversationMode?: AgentConversationMode;
};
export type AgentConversationMode = ApiSchemas["AgentConfig"]["conversationMode"];
export type AgentMcpTestResult = { tools: Array<{ name: string; label: string }> };
export type Environment = ApiSchemas["Environment"];
export type EnvironmentSecret = ApiSchemas["EnvironmentSecret"];
export type ApiKey = ApiSchemas["ApiKey"];
export type ApiKeyCreated = ApiSchemas["ApiKeyCreated"];
export type SessionShare = ApiSchemas["SessionShare"];
export type SharedConversation = ApiSchemas["SharedConversation"];
export type SessionSecret = ApiSchemas["SessionSecret"];
export type UserRequest = ApiSchemas["UserRequest"];

export type AgentTask = ApiSchemas["AgentTask"];
export type AgentTaskRun = ApiSchemas["AgentTaskRun"];
export type TaskScheduleKind = AgentTask["scheduleKind"];
export type AgentTaskStatus = AgentTask["status"];
export type AgentTaskOutcome = NonNullable<AgentTask["lastOutcome"]>;
export type AgentTaskRunOutcome = AgentTaskRun["outcome"];

export type Issue = ApiSchemas["Issue"];
export type IssueStatus = Issue["status"];
export type IssueVerdict = NonNullable<Issue["verdict"]>;
export type IssuePriority = Issue["priority"];
export type IssueAttempt = ApiSchemas["IssueAttempt"];
export type IssueNote = ApiSchemas["IssueNote"];
export type IssueDetail = Issue & { attempts: IssueAttempt[]; notes: IssueNote[] };
export type IssueResultSnapshot = NonNullable<IssueAttempt["snapshot"]>;

export type AgentFileEntry = ApiSchemas["FileEntry"];
export type AgentFileList = ApiSchemas["FileList"];
export type AgentFileContent = ApiSchemas["FileContent"];
export type AgentFileBatchResult = ApiSchemas["FileBatchResult"];
export type GitChange = ApiSchemas["GitChange"];
export type GitChangeArea = GitChange["area"];
export type GitChangeKind = GitChange["kind"];
export type GitStatus = ApiSchemas["GitStatus"];
export type GitDiffSide = ApiSchemas["GitDiffSide"];
export type GitFileDiff = ApiSchemas["GitFileDiff"];

export type HomeMemory = ApiSchemas["HomeMemory"];
export type HomeMemorySearchHit = ApiSchemas["HomeMemorySearchHit"];
export type HomeMemoryRevision = ApiSchemas["HomeMemoryRevision"];
export type HomeMemoryTidyReport = ApiSchemas["HomeMemoryTidyReport"];
export type HomeMemoryDreamReport = ApiSchemas["HomeMemoryDreamReport"];
export type HomeMemoryCaptureReport = ApiSchemas["HomeMemoryCaptureReport"];
export type HomeMemoryOverview = ApiSchemas["HomeMemoryOverview"];
export type HomeMemorySearchResult = {
  memories: HomeMemorySearchHit[];
  mode: "fast" | "semantic" | "deep";
  warning?: string;
  warnings?: string[];
  reasons?: Array<"semantic_fallback" | "source_stale">;
};
export type HomeMemoryForgettingRule = {
  contentHash: string;
  slotHash: string | null;
  scopeHash: string;
  terms: string[];
};

export type KnowledgeSource = ApiSchemas["KnowledgeSource"];
export type KnowledgeSourcePreviewSample = ApiSchemas["KnowledgeSourcePreviewSample"];
export type KnowledgeSourcePreview = ApiSchemas["KnowledgeSourcePreview"];
export type KnowledgeDocument = ApiSchemas["KnowledgeDocument"];
export type KnowledgeHit = ApiSchemas["KnowledgeHit"];
export type KnowledgeSearchResult = ApiSchemas["KnowledgeSearchResult"];
export type KnowledgeSearchReason = NonNullable<KnowledgeSearchResult["reasons"]>[number];
export type KnowledgeStatus = ApiSchemas["KnowledgeStatus"];
export type KnowledgeOverview = ApiSchemas["KnowledgeOverview"];
export type KnowledgeEmbedding = ApiSchemas["KnowledgeEmbedding"];

export type ImIntegration = ApiSchemas["ImIntegration"];
export type ImSetup = ApiSchemas["ImSetup"];
export type ImDelivery = ApiSchemas["ImDelivery"];
export type CollaborationSummary = ApiSchemas["CollaborationSummary"];
export type Collaborator = ApiSchemas["Collaborator"];
export type HelperSummary = ApiSchemas["HelperSummary"];
export type HelpersState = {
  helpers: HelperSummary[];
  error: string | null;
  tasks: Array<{ id: number; kind: string; state: string; background: boolean }>;
};
