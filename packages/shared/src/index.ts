import type { Op } from "@earendil-works/chord/delta";
export type { NestedToolSlot } from "@earendil-works/pi-durable";
export type { CodemodeToolDetails, CodemodeNestedCall } from "@earendil-works/pi-durable/codemode";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ApiSchemas } from "./api.ts";
import type { CollaborationReply } from "./collaborations.ts";
import type { HomeIssueUpdate } from "./home-issues.ts";
import type { Session } from "./sessions.ts";
export * from "./agent-appearance.ts";
export * from "./links.ts";
export * from "./generative-ui.ts";
export * from "./home-issues.ts";
export * from "./home-memory.ts";
export * from "./collaborations.ts";
export * from "./references.ts";
export * from "./user-requests.ts";
export * from "./updates.ts";
export { browserClipboardLimit } from "./browser.ts";
export type {
  BrowserControlState,
  BrowserTab,
  BrowserFrame,
  BrowserClientMessage,
  BrowserServerMessage,
} from "./browser.ts";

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

export {
  isEditableAssistantMessage,
  isUserMessage,
  parseSkillInvocation,
  updateAssistantMessageContent,
  updateUserMessageContent,
} from "./messages.ts";
export type { UserMessageEditOptions } from "./messages.ts";
export * from "./commands.ts";
export * from "./knowledge.ts";
export * from "./im.ts";
export * from "./run-events.ts";
export * from "./models.ts";
export * from "./records.ts";
export * from "./schemas.ts";
export * from "./sessions.ts";

export type UserRole = "admin" | "user";
export type User = ApiSchemas["User"];
export type SetupStatus = ApiSchemas["SetupStatus"];

/**
 * Why an OIDC sign-in was refused. Sent back to the login page as
 * `?auth_error=<code>`; the page owns the wording.
 */
export type OidcLoginErrorCode =
  | "not_allowed"
  | "not_linked"
  | "ambiguous_account"
  | "already_linked"
  | "expired"
  | "denied"
  | "failed";

/**
 * How a run ended.
 *
 * - `succeeded`: the last turn ended without an error and its result was saved.
 * - `failed`: the provider rejected the turn, the run threw, the run guard
 *   stopped it, or its result could not be saved.
 * - `cancelled`: a person stopped it.
 * - `interrupted`: the server shut down before it finished.
 */
export type AgentRunOutcome = "succeeded" | "failed" | "cancelled" | "interrupted";

export type AgentRunResult = {
  outcome: AgentRunOutcome;
  /** Why it did not succeed, in words a person can act on. */
  detail?: string;
};

/** Emitted after server-side run finalization, including persistence and title work, has completed. */
export type AgentRunFinishedEvent = {
  type: "run_finished";
  result: AgentRunResult;
};

/** Native live-state deltas plus committed messages and application notices. */
export type AgentRunEvent =
  | { type: "live_update"; ops: readonly Op[] }
  | { type: "queue_update"; items: import("./run-events.ts").QueuedInputItem[] }
  | { type: "message_end"; message: AgentMessage }
  | { type: "turn_end"; errorMessage?: string }
  /**
   * Automatic compaction could not keep the session inside its context budget.
   *
   * Carried on the run stream rather than persisted as a message: it describes
   * the session's configuration, not anything the agent said, and it stops being
   * true the moment the session moves onto a model with a bigger window. The
   * client shows it until the next run starts.
   */
  | { type: "context_pressure"; level: "warning" | "critical"; message: string }
  /**
   * A turn failed and the server fixed it without the user doing anything.
   *
   * Distinct from `context_pressure` because it must also *clear* the error the
   * client already showed: the failing `turn_end` reached it before the server
   * knew the failure was recoverable.
   */
  | { type: "run_recovered"; message: string }
  | { type: "agent_end" }
  | AgentRunFinishedEvent;

export type AgentRunEventEnvelope = {
  sequence: number;
  event: AgentRunEvent;
};

export type ActiveAgentRunSummary = {
  runId: string;
  sessionId: string;
  eventCursor: number;
};
export type SessionConnection = {
  session: Session;
  activeRun: ActiveAgentRunSummary | null;
  runProgress?: import("./run-events.ts").RunProgress;
  /** Saved Durable work that can be resumed or stopped after a server restart. */
  pendingWork?: boolean;
  userRequests?: import("./user-requests.ts").UserRequest[];
};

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
  };
  progress?: string;
  error?: string;
};

export type AgentConfig = Omit<
  ApiSchemas["AgentConfig"],
  "codemodeEnabled" | "generativeUiEnabled"
> & {
  codemodeEnabled?: boolean;
  generativeUiEnabled?: boolean;
};
export type AgentMcpTestResult = { tools: Array<{ name: string; label: string }> };
export type Environment = ApiSchemas["Environment"];
export type EnvironmentSecret = ApiSchemas["EnvironmentSecret"];
export type ApiKey = ApiSchemas["ApiKey"];
export type SessionShare = ApiSchemas["SessionShare"];
export type SharedConversation = ApiSchemas["SharedConversation"];
export type ApiKeyCreated = ApiSchemas["ApiKeyCreated"];

export type TaskScheduleKind = "cron" | "interval" | "once";
export type AgentTaskStatus = "active" | "paused" | "completed" | "disabled";
export type AgentTaskOutcome = AgentRunOutcome | "missed" | "skipped";
export type AgentTaskRunOutcome = AgentTaskOutcome | "running";
export type AgentTask = ApiSchemas["AgentTask"];
export type AgentTaskRun = ApiSchemas["AgentTaskRun"];

export type IssueStatus = ApiSchemas["Issue"]["status"];
export type IssueVerdict = NonNullable<ApiSchemas["Issue"]["verdict"]>;
export type IssuePriority = ApiSchemas["Issue"]["priority"];
export type Issue = ApiSchemas["Issue"];
export type IssueAttempt = ApiSchemas["IssueAttempt"];
export type IssueNote = ApiSchemas["IssueNote"];
export type IssueDetail = Issue & { attempts: IssueAttempt[]; notes: IssueNote[] };
export type IssueResultSnapshot = NonNullable<IssueAttempt["snapshot"]>;

export type AgentFileEntry = ApiSchemas["FileEntry"];
export type AgentFileList = ApiSchemas["FileList"];
export type AgentFileContent = ApiSchemas["FileContent"];
export type AgentFileBatchResult = ApiSchemas["FileBatchResult"];

export type GitChangeArea = ApiSchemas["GitChange"]["area"];
export type GitChangeKind = ApiSchemas["GitChange"]["kind"];
export type GitChange = ApiSchemas["GitChange"];
export type GitStatus = ApiSchemas["GitStatus"];
export type GitDiffSide = ApiSchemas["GitDiffSide"];
export type GitFileDiff = ApiSchemas["GitFileDiff"];

export type HelperSummary = ApiSchemas["HelperSummary"];
export type HelpersState = {
  helpers: HelperSummary[];
  error: string | null;
  tasks: Array<{ id: number; kind: string; state: string; background: boolean }>;
};
