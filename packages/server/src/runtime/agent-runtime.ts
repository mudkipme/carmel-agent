import {
  CompactionEntry,
  InboxDoc,
  type ConversationAbortResult,
  type SubmissionId,
  type TaskId,
  type LiveState,
  type InboxState,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  PiRun,
  BACKGROUND_CONTEXT as runContext,
  fitToolImages,
  formatSkillsForSystemPrompt,
  type Conversation,
  type RunChange,
  type AgentMessage,
} from "../effectors/pi-durable/index.ts";
import { and, eq } from "drizzle-orm";
import { now } from "../db/seed.ts";
import { byId, updateRows } from "../services/db-helpers.ts";
import {
  agents,
  collaborations,
  modelRefs,
  providerConfigs,
  sessions,
  users,
} from "../db/schema.ts";
import { serializeModelRef } from "../serializers.ts";
import {
  appendPiMessage,
  closePiSession,
  navigatePiSession,
  openPiSession,
  readPiSessionBranch,
  readPiSessionTitleMessages,
  retainPiSessionCompactions,
  type DisplayEntry,
} from "../services/pi-session-storage.ts";
import { resolveModelContext } from "../services/model-context.ts";
import {
  type AgentRunEvent,
  type PromptInput,
  type QueuedInputItem,
  type Session,
  getMessageReferences,
} from "@carmel-agent/shared";
import { clampThinkingLevel, type Api, type Model, type Models } from "@earendil-works/pi-ai";
import { createAgentError, modelInstruction, resolveServerModelRef } from "./model.ts";
import { loadAgentResources } from "./resources.ts";
import { classifyAssistantFailure, projectRunEvent } from "./run-events.ts";
import {
  createActiveAgentRun,
  emitRunEvent,
  finishAgentRun,
  type ActiveAgentRun,
} from "./run-stream.ts";
import {
  generateSessionTitle,
  isPlaceholderTitle,
  shouldGenerateSessionTitle,
} from "./session-title.ts";
import { createServerExecution, deferredToolsInstruction } from "./tools.ts";
import { dispatchPrompt } from "../effectors/pi-durable/resources.ts";
import {
  compactionSettingsForWindow,
  describeCompactionFailure,
  describeUnrecoveredOverflow,
  OVERFLOW_RECOVERED,
} from "../effectors/compaction-policy.ts";
import { formatTurnFailure, type TurnFailure } from "../effectors/failure-classifier.ts";
import { RunGuard, RunGuardError } from "../effectors/run-guard.ts";
import { RunOutcome, type RunAbortReason } from "../effectors/run-outcome.ts";
import { runGuardLimits, providerRequestTimeoutMs, RUN_GUARD_POLL_MS } from "./run-limits.ts";
import { errorMessage } from "../errors.ts";
import { browserControl } from "./browser-control.ts";
import { resolvePromptReferences, type ResolvedReferences } from "../services/prompt-references.ts";
import { formatBuiltinSkillsForSystemPrompt, isBuiltinSkill } from "./builtin-skills.ts";
import {
  blockingUserRequest,
  markUserReplySubmitted,
  pendingUserReply,
} from "../services/user-requests.ts";
import { USER_REQUEST_SIGNAL_KEY, UserRequestResponse } from "./user-request-tools.ts";
import { assertReceiverAccess } from "../collaborations/access.ts";
import { retainHelperHost } from "./helpers.ts";
import { configureHomeCompaction } from "./home-tools.ts";
import { assembleRunConfig } from "./compose.ts";

type SessionRecord = typeof sessions.$inferSelect;
type PiSession = Awaited<ReturnType<typeof openPiSession>>;
type ServerExecution = ReturnType<typeof createServerExecution>;

export { abortAgentRun, getActiveAgentRunForSession, whenRunFinished } from "./run-stream.ts";
export { dispatchPrompt as runHarnessPrompt } from "../effectors/pi-durable/resources.ts";

export type SessionRunAddons = {
  tools: ToolRegistration[];
  instructions: string;
  onQueueUpdate?: (entryIds: string[]) => void;
  onRunSettling?: (session: PiSession, abort?: ConversationAbortResult) => Promise<void>;
};

export type AgentRunInput = {
  notifyPlatform?: import("@carmel-agent/shared").ImPlatform;
  agent: typeof agents.$inferSelect;
  session: SessionRecord;
  modelRef: typeof modelRefs.$inferSelect;
  providerConfig?: typeof providerConfigs.$inferSelect;
  modelRuntime: Models;
  thinkingLevel: Session["thinkingLevel"];
  persistThinkingLevel?: boolean;
  promptInput?: PromptInput;
  promptDelivery?: {
    requestId: string;
    onSubmitted?: (entryId?: string) => void;
    source: Record<string, JsonValue>;
  };
  resolvedReferences?: ResolvedReferences;
  timezone?: string;
  sessionAddons?: SessionRunAddons;
};

type AgentRun = AgentRunInput & {
  run: ActiveAgentRun;
  abort: HarnessAbortGate;
  outcome: RunOutcome;
  model: Model<Api>;
};
const runningSessions = new Map<string, { conversation: Conversation; piSession: PiSession }>();

export function normalizePromptInput(input?: PromptInput) {
  if (!input) return undefined;
  const text = typeof input.text === "string" ? input.text : "";
  const images = Array.isArray(input.images)
    ? input.images.filter(
        (i) => i?.type === "image" && typeof i.data === "string" && typeof i.mimeType === "string",
      )
    : undefined;
  if (!text.trim() && !images?.length && !input.references?.length)
    throw new Error("Prompt input text or image content is required.");
  return {
    text,
    images: images?.length ? images : undefined,
    ...(input.references?.length ? { references: input.references } : {}),
  } satisfies PromptInput;
}

function projectInboxItems(inbox?: InboxState): QueuedInputItem[] {
  const items: QueuedInputItem[] = [];
  for (const item of inbox?.items ?? []) {
    if (item.mode !== "steer" && item.mode !== "followUp") continue;
    const data =
      item.entry?.data && typeof item.entry.data === "object"
        ? (item.entry.data as Record<string, unknown>)
        : undefined;
    let text = typeof data?.carmelDisplayText === "string" ? data.carmelDisplayText : "";
    let imageCount = 0;
    if (typeof item.content === "string") text ||= item.content;
    else if (Array.isArray(item.content)) {
      for (const p of item.content) {
        if (!p || typeof p !== "object") continue;
        if (p.type === "image") imageCount++;
        else if (p.type === "text" && typeof p.text === "string") text ||= p.text;
      }
    }
    const referenceCount = Array.isArray(data?.carmelReferences) ? data.carmelReferences.length : 0;
    items.push({
      id: String(item.id),
      mode: item.mode,
      text: text.replace(/\s+/gu, " ").trim().slice(0, 160),
      ...(imageCount > 0 ? { imageCount } : {}),
      ...(referenceCount > 0 ? { referenceCount } : {}),
    });
  }
  return items;
}

function getQueuedTarget(sessionId: string, submissionId: string) {
  const active = runningSessions.get(sessionId);
  const id = Number(submissionId);
  return active && Number.isSafeInteger(id) && id > 0
    ? { active, id: id as SubmissionId }
    : undefined;
}

const formatSubmissionEntryId = (id: SubmissionId, rec: { status: string; entry?: number }) =>
  rec.status === "placed" ? `durable:${rec.entry}` : `submission:${id}`;

const finishRun = (run: ActiveAgentRun, outcome: RunOutcome, reason?: RunAbortReason) => {
  const result = outcome.result(reason);
  emitRunEvent(run, { type: "run_finished", result });
  finishAgentRun(run, result);
};

export async function steerAgentRun(sessionId: string, text: string) {
  const active = runningSessions.get(sessionId);
  if (!active) return undefined;
  const sub = await active.conversation.submit(
    { type: "input", content: text, whenBusy: "steer" },
    runContext,
  );
  const rec = await sub.status(runContext);
  return { entryId: formatSubmissionEntryId(sub.id, rec), pending: rec.status === "queued" };
}

export async function queueAgentRunInput(
  sessionId: string,
  input: {
    promptInput: PromptInput;
    resolvedReferences?: ResolvedReferences;
    mode: "steer" | "followUp";
  },
) {
  const active = runningSessions.get(sessionId);
  if (!active) return undefined;
  const { text, images } = input.promptInput;
  const hidden = input.resolvedReferences?.context;
  const content =
    hidden || images?.length
      ? [
          { type: "text" as const, text },
          ...(hidden ? [{ type: "text" as const, text: hidden }] : []),
          ...(images ?? []),
        ]
      : text;
  const entry = input.resolvedReferences?.references.length
    ? {
        kind: "carmel.referenced-input",
        data: {
          carmelDisplayText: text,
          carmelReferences: input.resolvedReferences.references,
        } as unknown as JsonValue,
      }
    : undefined;
  try {
    const sub = await active.conversation.submit(
      {
        type: "input",
        content,
        ...(entry ? { entry } : {}),
        whenBusy: input.mode,
        whenIdle: "reject",
      },
      runContext,
    );
    const rec = await sub.status(runContext);
    return {
      id: String(sub.id),
      mode: input.mode,
      status: rec.status,
      entryId: formatSubmissionEntryId(sub.id, rec),
    };
  } catch (error) {
    if (error instanceof Error && error.name === "ConversationIdle") return undefined;
    throw error;
  }
}

export async function cancelQueuedAgentInput(sessionId: string, submissionId: string) {
  const t = getQueuedTarget(sessionId, submissionId);
  const sub = t && (await t.active.piSession.native.submission(t.id, runContext));
  return Boolean(sub && (await sub.abort(runContext)) === "aborted");
}

export async function promoteQueuedAgentInput(sessionId: string, submissionId: string) {
  const t = getQueuedTarget(sessionId, submissionId);
  return Boolean(
    t &&
    (await t.active.conversation.commit(async (tx) => {
      const item = (await tx.doc(InboxDoc, t.active.conversation.id)).items.find(
        (e) => e.id === t.id && e.mode === "followUp",
      );
      if (!item || item.mode !== "followUp") return false;
      item.mode = "steer";
      return true;
    }, runContext)),
  );
}

export async function reorderQueuedAgentInput(
  sessionId: string,
  submissionId: string,
  direction: "up" | "down",
) {
  const t = getQueuedTarget(sessionId, submissionId);
  return Boolean(
    t &&
    (await t.active.conversation.commit(async (tx) => {
      const inbox = await tx.doc(InboxDoc, t.active.conversation.id);
      const indices = inbox.items.flatMap((e, i) =>
        e.mode === "steer" || e.mode === "followUp" ? [i] : [],
      );
      const pos = indices.findIndex((i) => inbox.items[i]?.id === t.id);
      const nextPos = pos + (direction === "up" ? -1 : 1);
      if (pos < 0 || nextPos < 0 || nextPos >= indices.length) return false;
      const [a, b] = [indices[pos]!, indices[nextPos]!];
      [inbox.items[a], inbox.items[b]] = [inbox.items[b]!, inbox.items[a]!];
      return true;
    }, runContext)),
  );
}

function createAgentRun(input: AgentRunInput): AgentRun {
  if (input.promptInput && blockingUserRequest(input.session.id))
    throw new Error("Respond to the pending request before sending another message.");
  const abort = new HarnessAbortGate(Boolean(input.session.issueId));
  const run = createActiveAgentRun({
    runId:
      globalThis.crypto?.randomUUID?.() ??
      `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`,
    userId: input.session.userId,
    sessionId: input.session.id,
    abort: (reason) => abort.request(reason),
  });
  const model = resolveServerModelRef(
    serializeModelRef(input.modelRef),
    input.providerConfig,
    input.modelRuntime,
  );
  return { ...input, run, abort, outcome: new RunOutcome(), model };
}

const scheduleRun = (input: AgentRunInput, schedule: (fn: () => void) => void): ActiveAgentRun => {
  const ctx = createAgentRun(input);
  schedule(() => void startAgentRun(ctx));
  return ctx.run;
};

export const startDetachedAgentRun = (input: AgentRunInput) => scheduleRun(input, queueMicrotask);
export const admitAgentRun = (input: AgentRunInput) => scheduleRun(input, setImmediate);

async function startAgentRun(context: AgentRun) {
  const { run, abort, outcome, agent, session, model, thinkingLevel, promptInput } = context;
  if (run.started) return;
  run.started = true;
  if (abort.requested) return finishRun(run, outcome, abort.reason);

  const emit = (e: AgentRunEvent) => emitRunEvent(run, e);
  const retry = new RetryBranch();
  const contextReporter = new ContextReporter(model.contextWindow, emit);
  const guard = new RunGuard(runGuardLimits());
  let guardTimer: ReturnType<typeof setInterval> | undefined;
  let piSession: PiSession | undefined;
  let harness: PiRun | undefined;
  let execution: ServerExecution | undefined;
  let unsubscribe: (() => void) | undefined;
  let isHome = false;

  try {
    assertReceiverAccess(session.id, session.issueId);
    piSession = await openPiSession(session.id);
    execution = createServerExecution(
      agent,
      {
        signal: abort.signal,
        beforeCall() {
          if (guard.stop) throw new RunGuardError(guard.stop);
          const stop = guard.recordToolCall();
          if (stop) {
            abort.request("guard");
            throw new RunGuardError(stop);
          }
        },
      },
      session.userId,
      session.id,
    );
    await execution.prepare(abort.signal);

    const [resources, config] = await Promise.all([
      loadAgentResources(agent, execution.env),
      assembleRunConfig({
        agent,
        session,
        modelRef: context.modelRef,
        model,
        thinkingLevel,
        promptInput,
        promptDelivery: context.promptDelivery,
        timezone: context.timezone,
        notifyPlatform: context.notifyPlatform,
        abortSignal: abort.signal,
      }),
    ]);
    isHome = config.isHome;
    const tools = execution.resolveTools([
      ...config.tools,
      ...(context.sessionAddons?.tools ?? []),
    ]);
    const activeToolNames = tools.map((t) => t.name);
    harness = await PiRun.open(
      piSession,
      {
        models: context.modelRuntime,
        agent: { model: { provider: model.provider, modelId: model.id }, thinkingLevel, tools },
        sections: {
          ...config.sectionsBeforeBase,
          system: agent.systemPrompt.trim() || "You are a helpful assistant.",
          model: modelInstruction(model),
          project_context: resources.contextFiles.length
            ? `<project_context>\n\nProject-specific instructions and guidelines:\n\n${resources.contextFiles.map((f) => `<project_instructions path="${f.path}">\n${f.content}\n</project_instructions>`).join("\n\n")}\n\n</project_context>`
            : undefined,
          skills: activeToolNames.includes("read")
            ? formatSkillsForSystemPrompt(resources.skills.filter((s) => !isBuiltinSkill(s))) ||
              undefined
            : undefined,
          builtin_skills: formatBuiltinSkillsForSystemPrompt(resources.skills) || undefined,
          cwd: `Current working directory: ${execution.env.cwd.replaceAll("\\", "/")}`,
          ...config.sections(activeToolNames),
          deferred_tools: deferredToolsInstruction(tools),
          issue: context.sessionAddons?.instructions,
        },
        tools,
        env: execution.env,
        extensions: [
          fitToolImages,
          execution.guards(tools),
          ...config.extensionsBeforeExecution,
          ...execution.extensions,
          ...config.extensions,
        ],
        settings: {
          progress: { partialIntervalMs: 50, outputIntervalMs: 50 },
          stream: { timeoutMs: providerRequestTimeoutMs(), maxRetries: 2, maxRetryDelayMs: 60_000 },
          retry: { maxRetries: 2, baseDelayMs: 1_000 },
          compaction: compactionSettingsForWindow(model.contextWindow),
        },
      },
      runContext,
    );
    const { conversation } = piSession;
    runningSessions.set(session.id, { conversation, piSession });
    abort.attach(conversation);

    let lastQueueKey = "[]";
    const emitQueueIfChanged = (inbox?: InboxState) => {
      const items = projectInboxItems(inbox);
      const key = JSON.stringify(items);
      if (key === lastQueueKey) return;
      lastQueueKey = key;
      emit({ type: "queue_update", items });
    };
    unsubscribe = harness.observe((event: RunChange) => {
      if (!abort.requested && event.type === "state") {
        const inbox = event.value.docs["pi.inbox"] as InboxState | undefined;
        context.sessionAddons?.onQueueUpdate?.(
          (inbox?.items ?? []).map((i) => `submission:${i.id}`),
        );
        emitQueueIfChanged(inbox);
      }
      retry.observe(event);
      contextReporter.observe(event);
      const msg = event.type === "message_end" ? event.entry.model?.[0] : undefined;
      const stop =
        msg?.role === "toolResult" ? guard.recordToolCall() : (guard.recordActivity(), undefined);
      if (stop) abort.request("guard");
      const projected = projectRunEvent(event);
      if (projected) emit(projected);
      if (msg?.role === "assistant") {
        const failure = contextReporter.lastTurnFailure;
        const formattedFailure = failure ? formatTurnFailure(failure) : undefined;
        const hasOutput = msg.content.some(
          (p) =>
            (p.type === "text" && p.text.trim().length > 0) ||
            p.type === "toolCall" ||
            (p as { type: string }).type === "image",
        );
        outcome.recordTurnEnd({
          stopReason: msg.stopReason,
          detail: formattedFailure ?? msg.errorMessage,
          empty: msg.stopReason === "stop" && !hasOutput,
        });
        emit({ type: "turn_end", ...(formattedFailure ? { errorMessage: formattedFailure } : {}) });
      }
    });
    emitQueueIfChanged(harness.snapshot.docs["pi.inbox"] as InboxState | undefined);
    contextReporter.observe({ type: "state", value: harness.snapshot, ops: [] });
    guardTimer = setInterval(() => {
      const bc = browserControl(agent.environmentId);
      if (agent.permissions.bash && bc.isPaused && !bc.isDraining) return guard.recordActivity();
      if (guard.poll()) abort.request("guard");
    }, RUN_GUARD_POLL_MS);

    if (abort.requested) return void (await abort.stop(conversation));
    await conversation.configure(
      { model: { provider: model.provider, modelId: model.id }, thinkingLevel, tools },
      runContext,
    );
    if (isHome) await configureHomeCompaction(piSession, model.contextWindow, runContext);
    if (abort.requested) {
      await retry.restore(piSession, () => harness!.attach());
      return void (await abort.stop(conversation));
    }

    const userReply = !promptInput ? pendingUserReply(session.id) : undefined;
    if (userReply) {
      if (userReply.conversationId !== String(conversation.id))
        throw new Error("The request belongs to an earlier conversation branch.");
      const signalled = await piSession.native.signal(
        Number(userReply.taskId) as TaskId,
        UserRequestResponse,
        USER_REQUEST_SIGNAL_KEY,
        { status: userReply.status as "answered" | "cancelled" | "expired" },
        runContext,
      );
      if (signalled === "delivered" || signalled === "duplicate") await harness.resume(runContext);
      else if (signalled === "invalid") throw new Error("The request response was rejected.");
      else
        await harness.prompt(userReply.text, undefined, runContext, undefined, {
          requestId: userReply.requestId,
          receipt: userReply.receipt,
          onSubmitted: () => markUserReplySubmitted(userReply.id),
        });
    } else if (!promptInput && (await harness.hasPending(runContext))) {
      await harness.resume(runContext);
    } else {
      const prepared = await prepareAgentRunPrompt(piSession, promptInput, () => harness!.attach());
      retry.arm(prepared.retryOriginalLeafId);
      const resolved =
        context.resolvedReferences ??
        (await resolvePromptReferences(
          session.userId,
          agent,
          session.id,
          prepared.promptInput.references,
        ));
      await dispatchPrompt(
        {
          resources: {
            skills: resources.skills,
            promptTemplates: [
              ...resources.promptTemplates,
              ...agent.promptTemplates.map((t) => ({ name: t.name, content: t.body })),
            ],
          },
          prompt: (text, images) =>
            harness!.prompt(text, images, runContext, resolved, context.promptDelivery),
        },
        prepared.promptInput.text,
        prepared.promptInput.images,
      );
      if (!abort.requested && !guard.stop) await harness.resume(runContext);
    }
    if (guard.stop) throw new RunGuardError(guard.stop);
    if (retry.isAbandoned) throw new Error("Retry completed without persisting the user message.");
    contextReporter.reportUnrecoveredOverflow();
  } catch (error) {
    if (piSession && retry.isAbandoned)
      await retry
        .restore(piSession, () => harness?.attach() ?? Promise.resolve())
        .catch((e) => console.warn("Retry branch restoration failed:", errorMessage(e)));
    const errorEvent = createAgentError(error, model);
    outcome.recordThrown(formatTurnFailure(errorEvent.failure));
    try {
      if (piSession)
        for (const message of errorEvent.messages) await appendPiMessage(piSession, message);
    } catch (e) {
      console.warn("Session error persistence failed:", errorMessage(e));
      outcome.recordPersistenceFailure(errorMessage(e));
    }
    emit({ type: "agent_end" });
  } finally {
    if (guardTimer) clearInterval(guardTimer);
    runningSessions.delete(session.id);
    if (piSession && context.sessionAddons?.onRunSettling) {
      try {
        const result = abort.requested ? await abort.stop(piSession.conversation) : undefined;
        await context.sessionAddons.onRunSettling(piSession, result);
      } catch (error) {
        console.warn("Unable to settle issue updates:", errorMessage(error));
      }
    }
    await finalizeRun(context, { piSession, harness, execution, unsubscribe, isHome });
  }
}

type RunResources = {
  piSession?: PiSession;
  harness?: PiRun;
  execution?: ServerExecution;
  unsubscribe?: () => void;
  isHome: boolean;
};

async function finalizeRun(
  context: AgentRun,
  { piSession, harness, execution, unsubscribe, isHome }: RunResources,
) {
  const { run, abort, outcome, session, modelRef, model, modelRuntime, thinkingLevel } = context;
  if (abort.reason === "user")
    updateRows(collaborations, { waiting: false }, eq(collaborations.sourceSessionId, session.id));
  abort.release();

  let keepExecution = false;
  let finalMessages: AgentMessage[] = [];
  const step = async (fn: () => unknown, label: string, recordFailure = true) => {
    try {
      await fn();
    } catch (e) {
      console.warn(`${label}:`, errorMessage(e));
      if (recordFailure) outcome.recordPersistenceFailure(errorMessage(e));
    }
  };

  if (piSession) {
    await step(
      async () => {
        if (isPlaceholderTitle(session.title))
          finalMessages = await readPiSessionTitleMessages(piSession);
      },
      "Final transcript read failed",
      false,
    );
    await step(() => harness?.close(), "Pi harness close failed");
    if (isHome)
      await step(() => retainPiSessionCompactions(piSession), "Home session cleanup failed");
    if (execution)
      await step(async () => {
        if (await retainHelperHost(piSession, execution)) keepExecution = true;
      }, "Helper retention failed");
    await step(() => closePiSession(piSession), "Pi session cleanup failed");
  }

  await step(async () => {
    const persistedThinkingLevel =
      !context.persistThinkingLevel &&
      clampThinkingLevel(model, session.thinkingLevel) === session.thinkingLevel
        ? session.thinkingLevel
        : thinkingLevel;
    const rev = commitSessionAtRevision(session.id, session.revision, {
      modelRefId: modelRef.id,
      thinkingLevel: persistedThinkingLevel,
      updatedAt: now(),
    });
    if (rev === undefined)
      return console.warn(`Skipped stale agent-run finalization for session ${session.id}.`);
    if (!shouldGenerateSessionTitle(session.title, finalMessages)) return;
    await step(
      async () => {
        const fastRefId = byId(users, session.userId)?.fastTaskModelRefId;
        const fast = fastRefId ? await resolveModelContext(session.userId, fastRefId) : undefined;
        const title = await generateSessionTitle({
          ...(fast?.ok
            ? { model: fast.value.model, modelRuntime: fast.value.modelRuntime }
            : { model, modelRuntime }),
          messages: finalMessages,
        });
        if (
          title &&
          commitSessionAtRevision(session.id, rev, { title, updatedAt: now() }) === undefined
        )
          console.warn(`Skipped stale title update for session ${session.id}.`);
      },
      "Session title generation failed",
      false,
    );
  }, "Session persistence failed");

  unsubscribe?.();
  try {
    if (!keepExecution) await execution?.cleanup(runContext);
  } catch (e) {
    console.warn("Execution environment cleanup failed:", errorMessage(e));
  } finally {
    finishRun(run, outcome, abort.reason);
  }
}

export class HarnessAbortGate {
  readonly #controller = new AbortController();
  #requested = false;
  #reason?: RunAbortReason;
  #lane?: Pick<Conversation, "abort">;
  #stopping?: Promise<ConversationAbortResult>;

  constructor(private readonly background = false) {}

  stop(lane: Pick<Conversation, "abort">) {
    return (this.#stopping ??= lane.abort(runContext, { background: this.background }));
  }

  get requested() {
    return this.#requested;
  }
  get signal() {
    return this.#controller.signal;
  }
  get reason() {
    return this.#reason;
  }
  attach(lane: Pick<Conversation, "abort">) {
    this.#lane = lane;
  }
  release() {
    this.#lane = undefined;
  }

  request(reason: RunAbortReason = "user") {
    this.#requested = true;
    this.#reason ??= reason;
    this.#controller.abort();
    if (this.#lane)
      void this.stop(this.#lane).catch((e) =>
        console.warn("Conversation abort failed:", errorMessage(e)),
      );
  }
}

type NavigableTarget = PiSession | { moveTo(entryId: string | null): Promise<void> };

async function navigateTarget(
  target: NavigableTarget,
  entryId: string | null,
  onNavigate?: () => Promise<void>,
) {
  if ("moveTo" in target) return target.moveTo(entryId);
  await navigatePiSession(target, entryId);
  await onNavigate?.();
}

export class RetryBranch {
  #originalLeafId?: string;
  #messagePersisted = false;

  arm(leafId?: string) {
    this.#originalLeafId = leafId;
  }
  get isAbandoned() {
    return this.#originalLeafId !== undefined && !this.#messagePersisted;
  }

  observe(event: RunChange) {
    if (
      this.#originalLeafId &&
      event.type === "message_end" &&
      event.entry.model?.[0]?.role === "user"
    )
      this.#messagePersisted = true;
  }

  async restore(target: NavigableTarget, onNavigate?: () => Promise<void>) {
    if (this.#originalLeafId !== undefined)
      await navigateTarget(target, this.#originalLeafId, onNavigate);
  }
}

export async function prepareAgentRunPrompt(
  target:
    | PiSession
    | {
        readBranch(): Promise<readonly DisplayEntry[]>;
        moveTo(entryId: string | null): Promise<void>;
      },
  promptInput?: PromptInput,
  onNavigate?: () => Promise<void>,
): Promise<{ promptInput: PromptInput; retryOriginalLeafId?: string }> {
  if (promptInput) return { promptInput };
  const lastEntry = (
    "readBranch" in target ? await target.readBranch() : await readPiSessionBranch(target)
  ).at(-1);
  if (lastEntry?.type !== "message" || lastEntry.message.role !== "user")
    throw new Error("Cannot retry: the active session branch must end in a user message.");
  const message = lastEntry.message as Extract<AgentMessage, { role: "user" }>;
  const references = getMessageReferences(message);
  const parts = typeof message.content === "string" ? undefined : message.content;
  const text = parts
    ? parts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n\n")
    : (message.content as string);
  const images = parts?.filter((p) => p.type === "image");
  if (!text.trim() && !images?.length && !references.length)
    throw new Error("Cannot retry an empty user message.");
  await navigateTarget(target, lastEntry.parentId, onNavigate);
  return {
    promptInput: {
      text,
      ...(images?.length ? { images } : {}),
      ...(references.length ? { references } : {}),
    },
    retryOriginalLeafId: lastEntry.id,
  };
}

export class ContextReporter {
  #lastTurnFailure?: TurnFailure;
  #overflowCompaction: "none" | "completed" | "failed" = "none";
  #reportedCompactionFailure?: number;
  readonly #contextWindow?: number;
  readonly #emit: (event: AgentRunEvent) => void;

  constructor(contextWindow: number | undefined, emit: (event: AgentRunEvent) => void) {
    this.#contextWindow = contextWindow;
    this.#emit = emit;
  }

  get lastTurnFailure() {
    return this.#lastTurnFailure;
  }

  observe(event: RunChange) {
    if (event.type === "message_end") {
      if (event.entry.model?.[0]?.role === "assistant") {
        this.#lastTurnFailure = classifyAssistantFailure(event.entry.model[0], this.#contextWindow);
      } else if (
        event.entry.kind === CompactionEntry.kind &&
        (event.entry.data as { reason?: string } | undefined)?.reason === "overflow"
      ) {
        this.#overflowCompaction = "completed";
        this.#emit({ type: "run_recovered", message: OVERFLOW_RECOVERED });
      }
      return;
    }
    const failure = (event.value.docs["pi.live"] as LiveState | undefined)?.compactionFailure;
    if (!failure || failure.taskId === this.#reportedCompactionFailure) return;
    this.#reportedCompactionFailure = failure.taskId;
    if (failure.trigger === "overflow") this.#overflowCompaction = "failed";
    this.#emit({ type: "context_pressure", ...describeCompactionFailure(failure.error!) });
  }

  reportUnrecoveredOverflow() {
    if (
      this.#lastTurnFailure?.category !== "context_overflow" ||
      this.#overflowCompaction === "failed"
    )
      return;
    this.#emit({
      type: "context_pressure",
      ...describeUnrecoveredOverflow(this.#overflowCompaction === "completed"),
    });
  }
}

export function commitSessionAtRevision(
  sessionId: string,
  expectedRevision: number,
  patch: Partial<Pick<SessionRecord, "modelRefId" | "thinkingLevel" | "title" | "updatedAt">>,
) {
  const revision = expectedRevision + 1;
  return updateRows(
    sessions,
    { ...patch, revision },
    and(eq(sessions.id, sessionId), eq(sessions.revision, expectedRevision)),
  ).changes === 1
    ? revision
    : undefined;
}
