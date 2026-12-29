import { i18n } from "@lingui/core";
import { apiRoutes, type ApiSchemas } from "@carmel-agent/shared/api";
import type {
  AgentMessage,
  Api,
  ImageContent,
  Model,
  ThinkingLevel,
} from "@carmel-agent/shared/pi";
import type {
  ActiveAgentRunSummary,
  AgentRunEventEnvelope,
  PromptInput,
  RunProgress,
  Session,
  SessionConnection,
  UserRequest,
} from "@carmel-agent/shared";
import { api, ApiError, apiError, apiFetch, apiUrl } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import {
  applyConnectionToState,
  applyHistoryEntryPage,
  applyLiveProgress,
  applyRunEvent,
  buildAgentSnapshot,
  confirmPendingMessage,
  createTranscriptState,
  homeEventId,
  normalizePromptInput,
  prependOlderHistoryPage,
  type AgentConnection,
  type AgentSnapshot,
  type ContextPressure,
  type PendingMessage,
  type PromptOutcome,
  type TranscriptState,
} from "./remote-agent-state.ts";
import { openRunEventStream } from "./update-connection.ts";

export type { AgentConnection, AgentSnapshot, ContextPressure, PromptOutcome };

class FatalStreamError extends Error {}

export class RemoteAgent {
  private storeListeners = new Set<() => void>();
  private state: TranscriptState;
  private snapshotValue: AgentSnapshot;
  private abortController?: AbortController;
  private isStreaming = false;
  private reconnectError?: string;
  private runId?: string;
  private lastSequence = 0;
  private runFinished = false;
  private detachRequested = false;
  private stopRequested = false;
  private connectionRefresh = 0;
  private refreshWhenIdle = false;
  private homeQueue: AgentSnapshot["queuedInputs"] = [];

  constructor(
    private readonly config: {
      agentId: string;
      sessionId: string;
      modelRefId: string;
      model: Model<Api>;
      thinkingLevel: ThinkingLevel;
      messages: AgentMessage[];
      messageEntryIds?: string[];
      home?: boolean;
      olderCursor?: string;
      onConnection?: (connection: SessionConnection) => void;
      onHistoryPage?: (page: Session) => void;
      pendingWork?: boolean;
      userRequests?: UserRequest[];
      onRunComplete?: () => Promise<void> | void;
      openRunStream?: typeof openRunEventStream;
    },
  ) {
    this.state = createTranscriptState(config);
    this.snapshotValue = buildAgentSnapshot(this.state, this.isStreaming, this.reconnectError);
  }

  subscribeStore(onChange: () => void) {
    this.storeListeners.add(onChange);
    return () => this.storeListeners.delete(onChange);
  }

  getSnapshot() {
    return this.snapshotValue;
  }

  setMessages(messages: AgentMessage[], messageEntryIds: string[] = []) {
    this.state.messages = [...messages];
    for (const message of messages)
      confirmPendingMessage(this.state, message, Boolean(this.config.home));
    this.state.messageEntryIds = [...messageEntryIds];
    this.state.loadedEarlier = false;
    this.notify();
  }

  getMessageEntryIds() {
    return [...this.state.messageEntryIds];
  }

  setThinkingLevel(thinkingLevel: ThinkingLevel) {
    this.state.thinkingLevel = thinkingLevel;
    this.notify();
  }

  private notify() {
    this.snapshotValue = buildAgentSnapshot(this.state, this.isStreaming, this.reconnectError);
    if (this.homeQueue.length)
      this.snapshotValue.queuedInputs = [...this.state.queuedInputs, ...this.homeQueue];
    for (const onChange of this.storeListeners) onChange();
  }

  private fail(error: unknown) {
    this.state.errorMessage = errorMessage(error);
    this.notify();
  }

  get signal() {
    return this.abortController?.signal;
  }

  async abort() {
    if (this.config.home) {
      try {
        await api.stopHome(this.config.agentId);
        this.state.pendingMessages = [];
        this.notify();
        if (!this.isStreaming) await this.refreshConnection();
      } catch (error) {
        this.fail(error);
      }
      return;
    }
    if (this.runId) return this.requestAbort(this.runId);
    if (this.abortController) {
      this.stopRequested = true;
      return;
    }
    if (!this.state.hasPendingWork) return;
    const controller = this.beginRun();
    try {
      await api.abortSession(this.config.sessionId);
      await this.syncAndWatch(controller.signal, { remember: false });
      await this.notifyRunComplete();
    } catch (error) {
      this.fail(error);
    } finally {
      this.finishObservation();
    }
  }

  detach() {
    this.connectionRefresh++;
    this.detachRequested = true;
    this.abortController?.abort();
  }

  setModel(modelRefId: string, model: Model<Api>, thinkingLevel?: ThinkingLevel) {
    if (this.isStreaming) return;
    this.config.modelRefId = modelRefId;
    this.config.model = model;
    this.state.model = model;
    if (thinkingLevel) this.state.thinkingLevel = thinkingLevel;
    this.notify();
  }

  async prompt(
    input: string | AgentMessage | AgentMessage[],
    images?: ImageContent[],
    references?: PromptInput["references"],
    mode?: "followUp" | "steer",
  ): Promise<PromptOutcome> {
    const promptInput = normalizePromptInput(input, images);
    if (promptInput && references?.length) promptInput.references = references;
    if (this.abortController && promptInput) {
      if (!this.config.home || mode === "steer") {
        try {
          await api.queueSessionInput(this.config.sessionId, promptInput, mode ?? "followUp");
          return { status: "accepted" };
        } catch (error) {
          const raceEnd =
            error instanceof ApiError &&
            error.status === 409 &&
            (!this.abortController || this.config.home);
          if (!raceEnd) {
            this.fail(error);
            return { status: "rejected", error: errorMessage(error) };
          }
        }
      }
    } else if (this.abortController && !this.config.home) {
      throw new Error(i18n._("Agent is already processing."));
    }
    const queued =
      this.config.home &&
      (this.isStreaming ||
        this.state.hasPendingWork ||
        this.state.pendingMessages.length > 0 ||
        this.homeQueue.length > 0);
    const pendingMessage: PendingMessage | undefined =
      promptInput && !queued
        ? {
            requestId: this.config.home ? crypto.randomUUID() : undefined,
            message: {
              role: "user",
              content: [{ type: "text", text: promptInput.text }, ...(promptInput.images ?? [])],
              timestamp: Date.now(),
              references: promptInput.references,
            },
          }
        : undefined;
    if (pendingMessage) {
      this.state.pendingMessages = [...this.state.pendingMessages, pendingMessage];
      this.notify();
    }
    const outcome = await this.submitPrompt(promptInput, pendingMessage);
    if (outcome.status === "rejected" && pendingMessage) {
      this.state.pendingMessages = this.state.pendingMessages.filter((m) => m !== pendingMessage);
      this.notify();
    }
    return outcome;
  }

  private async submitPrompt(
    promptInput: PromptInput | undefined,
    pendingMessage?: PendingMessage,
  ): Promise<PromptOutcome> {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (this.config.home && promptInput) {
      try {
        const response = await apiFetch(
          apiUrl(apiRoutes.sendHomeMessage.path, { agentId: this.config.agentId }),
          {
            method: "POST",
            body: JSON.stringify({
              requestId: pendingMessage?.requestId ?? crypto.randomUUID(),
              promptInput,
              modelRefId: this.config.modelRefId,
              thinkingLevel: this.state.thinkingLevel,
              timezone,
            }),
          },
        );
        if (!response.ok) {
          const error = await apiError(response, i18n._("Unable to queue this message."));
          this.fail(error);
          return { status: "rejected", error: errorMessage(error) };
        }
        const admission = (await response.json()) as { eventId: string };
        if (pendingMessage) pendingMessage.eventId = admission.eventId;
        for (const message of this.state.messages) confirmPendingMessage(this.state, message, true);
        this.state.errorMessage = undefined;
        this.notify();
        void this.refreshHome();
        return { status: "accepted" };
      } catch (error) {
        this.fail(error);
        return { status: "unknown", error: errorMessage(error) };
      }
    }
    if (this.abortController) throw new Error(i18n._("Agent is already processing."));
    const controller = this.beginRun();
    let admitted = false;
    let rejection: string | undefined;

    try {
      let response: Response;
      try {
        response = await apiFetch(
          apiUrl(apiRoutes.startAgentRun.path, { id: this.config.agentId }),
          {
            method: "POST",
            body: JSON.stringify({
              sessionId: this.config.sessionId,
              modelRefId: this.config.modelRefId,
              thinkingLevel: this.state.thinkingLevel,
              promptInput,
              timezone,
            }),
            signal: controller.signal,
          },
        );
      } catch (error) {
        if (controller.signal.aborted) throw error;
        this.markReconnecting(error);
        if (
          await this.retryWithBackoff<boolean>(controller.signal, async () => ({
            done: true,
            value: await this.syncAndWatch(controller.signal, { remember: true }),
          }))
        ) {
          admitted = true;
          await this.notifyRunComplete();
          return { status: "accepted" };
        }
        throw error;
      }
      if (response.status === 409) {
        this.state.pendingMessages = [];
        const summary = (await response.json().catch(() => undefined)) as
          | Partial<ActiveAgentRunSummary>
          | undefined;
        const activeRunId = response.headers.get("x-agent-run-id") ?? summary?.runId;
        rejection = i18n._(
          "This conversation already has a run in progress; your message was not sent.",
        );
        if (!activeRunId) throw new Error(rejection);
        await this.syncAndWatch(controller.signal, { expectedRunId: activeRunId, remember: true });
        this.state.errorMessage = rejection;
        await this.notifyRunComplete();
        return { status: "rejected", error: rejection };
      }
      if (!response.ok || !response.body) {
        const error = await apiError(
          response,
          i18n._("Agent request failed with {status}", { status: response.status }),
        );
        rejection = errorMessage(error);
        throw error;
      }
      const admittedRun = (await response.json().catch(() => undefined)) as
        | { runId?: string }
        | undefined;
      const runId = response.headers.get("x-agent-run-id") ?? admittedRun?.runId;
      if (!runId) throw new Error(i18n._("Agent response did not identify its server run."));
      this.rememberRun(runId);
      admitted = true;
      this.state.hasPendingWork = false;
      await this.watchRun(runId, controller.signal);
      await this.notifyRunComplete();
      return { status: "accepted" };
    } catch (error) {
      if (!(this.detachRequested && controller.signal.aborted)) {
        this.state.errorMessage = errorMessage(error);
        await this.notifyRunComplete();
      }
      if (admitted) return { status: "accepted" };
      return rejection === undefined
        ? { status: "unknown", error: errorMessage(error) }
        : { status: "rejected", error: rejection };
    } finally {
      this.finishObservation();
    }
  }

  async attachToRun(
    runId: string,
    baseMessages?: AgentMessage[],
    afterSequence = 0,
    progress?: RunProgress,
  ) {
    if (this.abortController) throw new Error(i18n._("Agent is already processing."));
    if (baseMessages) this.state.messages = [...baseMessages];
    const controller = this.beginRun(afterSequence, progress);
    this.runId = runId;
    try {
      await this.watchRun(runId, controller.signal);
      await this.notifyRunComplete();
    } catch (error) {
      if (!(this.detachRequested && controller.signal.aborted)) {
        this.state.errorMessage = errorMessage(error);
        await this.notifyRunComplete();
      }
    } finally {
      this.finishObservation();
    }
  }

  async continue() {
    if (this.state.messages.at(-1)?.role !== "user")
      throw new Error(i18n._("Cannot continue from current message state."));
    this.state.replaceNextUserMessage = true;
    return this.prompt([]);
  }

  resume() {
    return this.prompt([]);
  }

  dismissError() {
    if (this.state.errorMessage === undefined) return;
    this.state.errorMessage = undefined;
    this.notify();
  }

  private async notifyRunComplete() {
    try {
      await this.config.onRunComplete?.();
    } catch (error) {
      this.fail(error);
    }
  }

  private beginRun(afterSequence = 0, progress?: RunProgress) {
    this.connectionRefresh++;
    const controller = new AbortController();
    this.abortController = controller;
    this.isStreaming = true;
    applyLiveProgress(this.state, progress?.live);
    this.state.queuedInputs = progress?.queuedInputs ?? [];
    this.state.errorMessage = progress?.errorMessage;
    this.state.contextPressure = progress?.contextPressure;
    this.runId = undefined;
    this.lastSequence = afterSequence;
    this.runFinished = false;
    this.detachRequested = false;
    this.stopRequested = false;
    this.reconnectError = undefined;
    this.notify();
    return controller;
  }

  private finishObservation() {
    const refresh = this.refreshWhenIdle && !this.detachRequested;
    this.refreshWhenIdle = false;
    if (!this.config.home) this.state.pendingMessages = [];
    this.isStreaming = false;
    this.state.streamingMessage = undefined;
    this.state.pendingToolCalls = new Set();
    this.state.nestedTools = [];
    this.state.queuedInputs = [];
    this.abortController = undefined;
    this.runId = undefined;
    this.detachRequested = false;
    this.state.replaceNextUserMessage = false;
    this.stopRequested = false;
    this.reconnectError = undefined;
    this.notify();
    if (refresh) void this.refreshHome().catch((error) => this.fail(error));
  }

  private rememberRun(runId: string) {
    this.runId = runId;
    if (this.stopRequested) void this.requestAbort(runId);
  }

  private async requestAbort(runId: string) {
    try {
      await api.abortAgentRun(runId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return;
      this.fail(error);
    }
  }

  private async syncAndWatch(
    signal: AbortSignal,
    options: { expectedRunId?: string; remember: boolean },
  ) {
    const connection = await api.getSessionConnection(this.config.sessionId, signal);
    this.applyConnectionSnapshot(connection);
    const active = connection.activeRun;
    if (!active || (options.expectedRunId && active.runId !== options.expectedRunId)) return false;
    if (options.remember) this.rememberRun(active.runId);
    else this.runId = active.runId;
    this.lastSequence = active.eventCursor;
    await this.watchRun(active.runId, signal);
    return true;
  }

  private async retryWithBackoff<T>(
    signal: AbortSignal,
    step: () => Promise<
      { done: true; value: T } | { done: false; resetDelay?: boolean } | { fatal: Error }
    >,
  ): Promise<T> {
    let delayMs = 0;
    while (true) {
      if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      if (delayMs > 0) await waitForReconnect(delayMs, signal);
      try {
        const result = await step();
        if ("fatal" in result) throw result.fatal;
        if (result.done) return result.value;
        if (result.resetDelay) delayMs = 0;
      } catch (error) {
        if (signal.aborted || error instanceof FatalStreamError) throw error;
        this.markReconnecting(error);
        delayMs = delayMs === 0 ? 100 : Math.min(delayMs * 2, 2_000);
      }
    }
  }

  private async watchRun(runId: string, signal: AbortSignal) {
    await this.retryWithBackoff<void>(signal, async () => {
      if (this.runFinished) return { done: true, value: undefined };
      const response = await (this.config.openRunStream ?? openRunEventStream)(
        runId,
        this.lastSequence,
        signal,
      );
      if (response.status === 404) return { done: true, value: undefined };
      if (response.status === 409) {
        const connection = await api.getSessionConnection(this.config.sessionId, signal);
        this.applyConnectionSnapshot(connection);
        if (connection.activeRun?.runId !== runId) return { done: true, value: undefined };
        this.lastSequence = connection.activeRun.eventCursor;
        return { done: false, resetDelay: true };
      }
      if (response.status !== 200)
        return { fatal: new FatalStreamError(i18n._("Invalid agent event cursor.")) };
      if (this.reconnectError !== undefined) {
        this.reconnectError = undefined;
        this.notify();
      }
      await this.consumeEvents(response.events);
      return this.runFinished
        ? { done: true, value: undefined }
        : { done: false, resetDelay: true };
    });
  }

  applyConnectionSnapshot(connection: SessionConnection, preserveHistory = true) {
    this.reconnectError = undefined;
    const merged = applyConnectionToState(this.state, connection, {
      preserveHistory,
      isObserving: Boolean(this.abortController),
      home: Boolean(this.config.home),
    });
    this.config.onConnection?.(merged);
    this.notify();
  }

  async openEntry(entryId: string) {
    if (this.isStreaming) return;
    const page = await api.getSessionHistory(this.config.sessionId, "", entryId);
    applyHistoryEntryPage(this.state, page);
    this.config.onConnection?.({ session: page, activeRun: null });
    this.notify();
  }

  async loadOlder() {
    if (!this.state.olderCursor || this.isStreaming) return;
    const page = await api.getSessionHistory(this.config.sessionId, this.state.olderCursor);
    prependOlderHistoryPage(this.state, page);
    this.config.onHistoryPage?.(page);
    this.notify();
  }

  applyHomeEvents(events: ApiSchemas["HomeStatus"]["events"]) {
    const pending = this.state.pendingMessages[0];
    const current =
      pending &&
      events.find(
        (e) => e.id === pending.eventId || (e.requestId && e.requestId === pending.requestId),
      );
    if (current) {
      pending.eventId = current.id;
      if (
        current.status === "failed" ||
        current.status === "interrupted" ||
        this.state.messages.some((m) => homeEventId(m) === current.id)
      )
        this.state.pendingMessages = [];
    }
    this.homeQueue = events
      .filter(
        (e) =>
          e !== current &&
          e.kind === "input" &&
          (e.status === "queued" || e.status === "preparing") &&
          !this.state.messages.some((m) => homeEventId(m) === e.id),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((e) => ({
        id: e.id,
        mode: "followUp",
        text: e.preview ?? "",
        imageCount: e.imageCount || undefined,
        referenceCount: e.referenceCount || undefined,
      }));
    this.notify();
  }

  async refreshHome() {
    if (this.abortController) {
      this.refreshWhenIdle = true;
      return;
    }
    if (this.state.historyOnly) return;
    const refresh = ++this.connectionRefresh;
    const connection = await api.getSessionConnection(this.config.sessionId);
    if (
      refresh !== this.connectionRefresh ||
      this.abortController ||
      this.state.historyOnly ||
      this.detachRequested
    )
      return;
    this.applyConnectionSnapshot(connection);
    if (connection.activeRun && !this.state.historyOnly)
      void this.attachToRun(
        connection.activeRun.runId,
        this.state.messages,
        connection.activeRun.eventCursor,
        connection.runProgress,
      );
  }

  async refreshConnection() {
    this.applyConnectionSnapshot(await api.getSessionConnection(this.config.sessionId), false);
  }

  private async consumeEvents(events: ReadableStream<AgentRunEventEnvelope>) {
    const reader = events.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return;
        this.processEnvelope(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private processEnvelope(envelope: AgentRunEventEnvelope) {
    if (!Number.isSafeInteger(envelope.sequence) || envelope.sequence < 1 || !envelope.event)
      throw new Error(i18n._("Invalid agent event envelope."));
    if (envelope.sequence <= this.lastSequence) return;
    if (envelope.sequence !== this.lastSequence + 1)
      throw new Error(
        i18n._("Agent event sequence gap: expected {value}, received {sequence}.", {
          value: this.lastSequence + 1,
          sequence: envelope.sequence,
        }),
      );
    this.lastSequence = envelope.sequence;
    if (applyRunEvent(this.state, envelope.event, Boolean(this.config.home)).runFinished)
      this.runFinished = true;
    this.notify();
  }

  private markReconnecting(error: unknown) {
    this.reconnectError = errorMessage(error);
    this.notify();
  }
}

function waitForReconnect(delayMs: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abortReason = () => signal.reason ?? new DOMException("Aborted", "AbortError");
    if (signal.aborted) return reject(abortReason());
    const onAbort = () => {
      clearTimeout(timeout);
      reject(abortReason());
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
