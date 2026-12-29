import { i18n } from "@lingui/core";
import {
  clampThinkingLevel,
  type AgentMessage,
  type Api,
  type ImageContent,
  type Model,
  type ThinkingLevel,
} from "@carmel-agent/shared/pi";
import {
  applyRunProgress,
  type AgentRunEvent,
  type NestedToolSlot,
  type PromptInput,
  type QueuedInputItem,
  type ReferenceMessage,
  type RunProgress,
  type Session,
  type SessionConnection,
  type UserRequest,
} from "@carmel-agent/shared";

export type AgentConnection = { status: "connected" } | { status: "reconnecting"; message: string };
export type ContextPressure = NonNullable<RunProgress["contextPressure"]>;
export type PendingMessage = { message: ReferenceMessage; requestId?: string; eventId?: string };

export type AgentSnapshot = {
  messages: AgentMessage[];
  messageEntryIds: string[];
  olderCursor?: string;
  loadedEarlier?: boolean;
  historyOnly?: boolean;
  streamingMessage?: AgentMessage;
  pendingToolCalls: Set<string>;
  nestedTools?: readonly NestedToolSlot[];
  queuedInputs: QueuedInputItem[];
  isStreaming: boolean;
  hasPendingWork: boolean;
  connection: AgentConnection;
  userRequests: UserRequest[];
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  errorMessage?: string;
  contextPressure?: ContextPressure;
};

export type PromptOutcome =
  | { status: "accepted" }
  | { status: "rejected"; error: string }
  | { status: "unknown"; error: string };

export type TranscriptState = Omit<
  AgentSnapshot,
  "isStreaming" | "connection" | "loadedEarlier" | "historyOnly" | "nestedTools"
> & {
  pendingMessages: PendingMessage[];
  loadedEarlier: boolean;
  historyOnly: boolean;
  live?: RunProgress["live"];
  nestedTools: readonly NestedToolSlot[];
  replaceNextUserMessage: boolean;
};

export function createTranscriptState(initial: {
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  messages: AgentMessage[];
  messageEntryIds?: string[];
  olderCursor?: string;
  pendingWork?: boolean;
  userRequests?: UserRequest[];
}): TranscriptState {
  return {
    messages: [...initial.messages],
    pendingMessages: [],
    messageEntryIds: [...(initial.messageEntryIds ?? [])],
    loadedEarlier: false,
    olderCursor: initial.olderCursor,
    historyOnly: false,
    streamingMessage: undefined,
    pendingToolCalls: new Set(),
    nestedTools: [],
    queuedInputs: [],
    hasPendingWork: initial.pendingWork ?? false,
    userRequests: initial.userRequests ?? [],
    model: initial.model,
    thinkingLevel: clampThinkingLevel(initial.model, initial.thinkingLevel),
    errorMessage: undefined,
    contextPressure: undefined,
    replaceNextUserMessage: false,
  };
}

export function buildAgentSnapshot(
  state: TranscriptState,
  isStreaming: boolean,
  reconnectError?: string,
): AgentSnapshot {
  const { pendingMessages, live: _live, replaceNextUserMessage: _r, ...rest } = state;
  return {
    ...rest,
    messages: pendingMessages.length
      ? [...state.messages, ...pendingMessages.map((p) => p.message)]
      : state.messages,
    isStreaming,
    connection:
      reconnectError === undefined
        ? { status: "connected" }
        : { status: "reconnecting", message: reconnectError },
  };
}

export function applyLiveProgress(state: TranscriptState, live: RunProgress["live"]) {
  state.live = live;
  state.streamingMessage = live?.generation?.message as AgentMessage | undefined;
  state.pendingToolCalls = new Set(
    live?.tools?.filter((c) => c.status !== "done").map((c) => c.callId),
  );
  state.nestedTools = live?.nestedTools ?? [];
}

export function homeEventId(message: AgentMessage) {
  return (message as AgentMessage & { homeEventId?: string }).homeEventId;
}

export function confirmPendingMessage(
  state: TranscriptState,
  message: AgentMessage,
  home: boolean,
) {
  if (message.role !== "user") return;
  const eventId = homeEventId(message);
  const index = home ? state.pendingMessages.findIndex((p) => eventId && p.eventId === eventId) : 0;
  if (index >= 0) state.pendingMessages = state.pendingMessages.filter((_, i) => i !== index);
}

export function applyConnectionToState(
  state: TranscriptState,
  connection: SessionConnection,
  options: { preserveHistory: boolean; isObserving: boolean; home: boolean },
): SessionConnection {
  const recent = connection.session;
  const overlap =
    options.preserveHistory && state.loadedEarlier && !state.historyOnly
      ? state.messageEntryIds.indexOf(recent.messageEntryIds[0] ?? "")
      : -1;
  state.historyOnly = false;
  if (overlap >= 0) {
    const messages = [...state.messages.slice(0, overlap), ...recent.messages];
    const messageEntryIds = [...state.messageEntryIds.slice(0, overlap), ...recent.messageEntryIds];
    state.historyOnly = messages.length > 500;
    connection = {
      ...connection,
      session: {
        ...recent,
        messages: messages.slice(0, 500),
        messageEntryIds: messageEntryIds.slice(0, 500),
        olderCursor: state.olderCursor,
      },
    };
  } else state.loadedEarlier = false;
  const conversationChanged =
    connection.session.messageEntryIds.at(-1) !== state.messageEntryIds.at(-1);
  state.messages = [...connection.session.messages];
  for (const message of state.messages) confirmPendingMessage(state, message, options.home);
  state.messageEntryIds = [...connection.session.messageEntryIds];
  state.olderCursor = connection.session.olderCursor;
  state.hasPendingWork = connection.pendingWork ?? false;
  state.userRequests = connection.userRequests ?? [];
  state.thinkingLevel = clampThinkingLevel(state.model, connection.session.thinkingLevel);
  applyLiveProgress(state, connection.runProgress?.live);
  state.queuedInputs = connection.runProgress?.queuedInputs ?? [];
  if (connection.runProgress) {
    state.errorMessage = connection.runProgress.errorMessage;
    state.contextPressure = connection.runProgress.contextPressure;
  } else if (conversationChanged && !options.isObserving) {
    const last = state.messages.at(-1);
    state.errorMessage =
      last?.role === "assistant" && last.stopReason === "error" ? last.errorMessage : undefined;
  }
  return connection;
}

export function applyHistoryEntryPage(state: TranscriptState, page: Session) {
  state.messages = page.messages;
  state.messageEntryIds = page.messageEntryIds;
  state.loadedEarlier = false;
  state.olderCursor = page.olderCursor;
  state.historyOnly = true;
}

export function prependOlderHistoryPage(state: TranscriptState, page: Session) {
  const combined = [...page.messages, ...state.messages];
  state.historyOnly = state.historyOnly || combined.length > 500;
  state.messages = combined.slice(0, 500);
  state.messageEntryIds = [...page.messageEntryIds, ...state.messageEntryIds].slice(0, 500);
  state.loadedEarlier = true;
  state.olderCursor = page.olderCursor;
}

export function applyRunEvent(state: TranscriptState, event: AgentRunEvent, home: boolean) {
  const progress = applyRunProgress(
    { live: state.live, errorMessage: state.errorMessage, contextPressure: state.contextPressure },
    event,
  );
  if (event.type === "live_update" || event.type === "run_finished")
    applyLiveProgress(state, progress.live);
  let runFinished = false;
  switch (event.type) {
    case "queue_update":
      state.queuedInputs = event.items;
      break;
    case "message_end":
      state.streamingMessage = undefined;
      confirmPendingMessage(state, event.message, home);
      if (state.replaceNextUserMessage && event.message.role === "user") {
        state.messages = [...state.messages.slice(0, -1), event.message];
        state.replaceNextUserMessage = false;
      } else state.messages = [...state.messages, event.message];
      break;
    case "turn_end":
      if (event.errorMessage) state.errorMessage = event.errorMessage;
      break;
    case "run_recovered":
      state.errorMessage = undefined;
      state.contextPressure = { level: "warning", message: event.message };
      break;
    case "context_pressure":
      state.contextPressure = { level: event.level, message: event.message };
      break;
    case "agent_end":
      state.streamingMessage = undefined;
      break;
    case "run_finished":
      runFinished = true;
      state.streamingMessage = undefined;
      state.pendingToolCalls = new Set();
      state.queuedInputs = [];
      if (
        (event.result.outcome === "failed" || event.result.outcome === "interrupted") &&
        !state.errorMessage
      )
        state.errorMessage = event.result.detail ?? i18n._("This run did not finish successfully.");
      break;
  }
  return { runFinished };
}

export function normalizePromptInput(
  input: string | AgentMessage | AgentMessage[],
  images?: ImageContent[],
): PromptInput | undefined {
  if (typeof input === "string")
    return { text: input, images: images?.length ? images : undefined };
  const textParts: string[] = [];
  const imageParts: ImageContent[] = [];
  for (const message of Array.isArray(input) ? input : [input]) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "text") textParts.push(part.text);
      if (part.type === "image") imageParts.push(part);
    }
  }
  if (!textParts.length && !imageParts.length) return undefined;
  return { text: textParts.join("\n\n"), images: imageParts.length ? imageParts : undefined };
}
