import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { obj, str, num, bool, opt } from "@earendil-works/pi-schema";
import {
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  hook,
  section,
  ToolTask,
  type ConversationHandle,
  type ConversationId,
  type EntryRecord,
  type Extension,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { eq } from "drizzle-orm";
import { db } from "../db/index.ts";
import { helperHosts, sessions } from "../db/schema.ts";
import { compactionSettingsForWindow } from "../effectors/compaction-policy.ts";
import { fitToolImages } from "../effectors/pi-durable/index.ts";
import { errorMessage } from "../errors.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import { byId, deleteRows, findAll, insertRow, updateRows } from "../services/db-helpers.ts";
import { publishHomeEvent } from "../services/home-events.ts";
import { resolveRunModel } from "../services/model-context.ts";
import {
  closePiSession,
  openPiSession,
  piSessionHasPendingWork,
  withPiSession,
  type PiSession,
} from "../services/pi-session-storage.ts";
import { startWakeLoop, type WakeLoop } from "../wake-loop.ts";
import { carmelLinkInstructions } from "./carmel-links.ts";
import { getActiveAgentRunForSessionId } from "./run-stream.ts";
import { modelInstruction } from "./model.ts";
import { createSessionSearchTools } from "./session-search-tools.ts";
import { createServerExecution } from "./tools.ts";

export type HelperRecord = {
  userId: string;
  agentId: string;
  callId: number;
  id: number;
  parentId: number;
  name: string;
  task: string;
  background: boolean;
  createdAt: number;
  wakeAt: number;
  deadline: number;
  status: "working" | "sleeping" | "reporting" | "done" | "failed" | "stopped";
  reporterId?: number;
  answer?: string;
  uncollected?: boolean;
};

export const Helpers = defineDoc({
  kind: "carmel.helpers",
  version: 1,
  scope: "session",
  initial: () => ({ items: {} as Record<string, HelperRecord> }),
  checkpointWhen: () => false,
});

const helperFileTools = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "knowledge_search",
  "knowledge_read",
  "load_builtin_skill",
]);
const helperNetworkTools = new Set(["exa_search", "fetch_url"]);
export const helperReadTools = new Set([
  ...helperFileTools,
  "session_search",
  "session_read",
  ...helperNetworkTools,
]);

export const isActiveHelper = (h: HelperRecord) =>
  h.status === "working" || h.status === "sleeping" || h.status === "reporting";
const isActiveBg = (h: HelperRecord) => h.background && isActiveHelper(h);
const textOut = (text: string) => ({ output: [{ type: "text" as const, text }] });
const helperEntry = async (tx: Tx, id: number) => (await tx.doc(Helpers)).items[String(id)];
const setHostError = (sessionId: string, error: string | null) =>
  updateRows(helperHosts, { error }, eq(helperHosts.sessionId, sessionId));
const subtaskPath = (owner: { sessionId: string; agentId: string }, id: number) => {
  const issueId = byId(sessions, owner.sessionId)?.issueId;
  return issueId
    ? `/agents/${owner.agentId}/tasks/${issueId}?subtask=${id}&subtaskSession=${owner.sessionId}`
    : `/agents/${owner.agentId}/sessions/${owner.sessionId}?subtask=${id}`;
};

type HelperRunOutcome = { status: "done" | "failed" | "stopped"; answer: string };
type HelperRunnerHost = {
  now(): number;
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
  setTimer?(fn: () => void, ms: number): () => void;
};

async function runHelperChild(
  host: HelperRunnerHost,
  helper: HelperRecord,
  requestId: string,
  context: Context,
  fallbackAnswer?: string,
): Promise<(tx: Tx) => Promise<HelperRunOutcome>> {
  const child = (await host.conversation(helper.id as ConversationId, context))!;
  if (host.now() >= helper.deadline) {
    await child.abort(context);
    return async () => ({ status: "failed", answer: "The subtask reached its five-minute limit." });
  }
  const abortChild = () =>
    void child.abort(host.setTimer ? context : BACKGROUND_CONTEXT).catch(() => {});
  const cancelTimer = host.setTimer
    ? host.setTimer(abortChild, helper.deadline - host.now())
    : (() => {
        const t = setTimeout(abortChild, Math.max(0, helper.deadline - host.now()));
        return () => clearTimeout(t);
      })();
  try {
    const settled = await (
      await child.submit({ type: "input", content: helper.task, requestId }, context)
    ).wait(context);
    return async (tx) => {
      if (settled.status === "done" && settled.type === "input") {
        const m = ((await tx.entry(settled.answer)) as EntryRecord | undefined)?.model?.[0];
        const text =
          m?.role === "assistant"
            ? m.content
                .filter((p) => p.type === "text")
                .map((p) => p.text)
                .join("\n")
                .slice(0, 12000)
            : undefined;
        return { status: "done", answer: text ?? fallbackAnswer ?? "" };
      }
      const status =
        settled.status === "unanswered" && settled.reason === "aborted" ? "stopped" : "failed";
      return {
        status,
        answer:
          fallbackAnswer ??
          `The subtask ${host.now() >= helper.deadline ? "reached its time limit" : settled.status === "unanswered" ? settled.reason : "stopped"}.`,
      };
    };
  } finally {
    cancelTimer();
  }
}

async function reconcileForegroundHelpers(tx: Tx) {
  const state = await tx.doc(Helpers);
  for (const h of Object.values(state.items)) {
    if (
      !h.background &&
      h.status === "working" &&
      (await tx.task(h.callId as TaskId))?.state.status === "terminal"
    )
      h.status = "stopped";
  }
  return state;
}

const Anchor = defineTask<null, { phase: "done" }, null>({
  name: "carmel.helper-anchor",
  version: 1,
  initial: () => ({ phase: "done" }),
  phases: {
    done: (_t, rt, ctx) =>
      rt.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        ctx,
      ),
  },
  abort: (_t, rt, ctx) =>
    rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

type ReporterInput = { sessionId: string; userId: string; agentId: string; helperId: number };
type ReporterState =
  | { phase: "wait" }
  | { phase: "work" }
  | { phase: "report"; answer: string; failed: boolean };

const Reporter = defineTask<ReporterInput, ReporterState, null>({
  name: "carmel.helper-reporter",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: async (t, rt, ctx) =>
      rt.sleepUntil(
        (await rt.snapshot(Helpers, ctx))!.items[String(t.input.helperId)]!.wakeAt,
        { phase: "work" },
        ctx,
      ),
    work: async (t, rt, ctx) => {
      const h = (await rt.snapshot(Helpers, ctx))!.items[String(t.input.helperId)]!;
      if (rt.now() < h.deadline)
        await rt.commit(
          async (tx) => void ((await helperEntry(tx, h.id))!.status = "working"),
          ctx,
        );
      const resolveOutcome = await runHelperChild(rt, h, `helper:${t.id}`, ctx);
      await rt.commit(async (tx) => {
        const { status, answer } = await resolveOutcome(tx);
        return {
          status: "running",
          checkpoint: { phase: "report", answer, failed: status !== "done" },
        };
      }, ctx);
    },
    report: async (t, rt, ctx) => {
      const cp = t.state.checkpoint;
      if (cp.phase !== "report") return;
      const h = (await rt.snapshot(Helpers, ctx))!.items[String(t.input.helperId)]!;
      await rt.commit(
        async (tx) => void ((await helperEntry(tx, h.id))!.status = "reporting"),
        ctx,
      );
      const issueId = byId(sessions, t.input.sessionId)?.issueId;
      if (!issueId)
        publishHomeEvent(t.input.userId, t.input.agentId, {
          sourceKey: `helper:${t.input.sessionId}:${t.id}`,
          kind: "notice",
          text: `[${h.name}](${subtaskPath(t.input, h.id)}) ${cp.failed ? "stopped" : "finished"}.`,
        });
      await rt.commit(async (tx) => {
        Object.assign((await helperEntry(tx, h.id))!, {
          status: cp.failed ? "failed" : "done",
          answer: cp.answer,
          ...(issueId ? { uncollected: true } : {}),
        });
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, ctx);
    },
  },
  abort: async (t, rt, ctx) => {
    await (await rt.conversation(t.input.helperId as ConversationId, ctx))?.abort(ctx);
    await rt.commit(async (tx) => {
      const h = await helperEntry(tx, t.input.helperId);
      if (h) h.status = "stopped";
      return { status: "terminal", outcome: { status: "aborted" } };
    }, ctx);
  },
});

export const helperTasks: Extension = defineExtension({
  name: "carmel-helper-tasks",
  tasks: [Anchor, Reporter],
  hooks: [
    hook(ToolTask, {
      beforeTool: async (call, api, ctx) => {
        const h = (await api.snapshot(Helpers, ctx))?.items[String(api.conversationId)];
        if (!h) return;
        const agent = readVisibleAgent(h.userId, h.agentId);
        if (!agent) return { block: "This agent is no longer available." };
        if (helperFileTools.has(call.name) && !agent.permissions.read)
          return { block: "Read permission is disabled for this agent." };
        if (helperNetworkTools.has(call.name) && !agent.permissions.network)
          return { block: "Network permission is disabled for this agent." };
      },
    }),
  ],
});

const HelpersExtensionPlaceholder = defineExtension({ name: "carmel-helpers" });

export function createHelperExtension(owner: {
  sessionId: string;
  userId: string;
  agentId: string;
}): Extension {
  const requireOwned = async (
    api: { conversationId: ConversationId; snapshot: typeof Helpers extends never ? never : any },
    ctx: Context,
    subtaskId: number,
    msg: string,
  ) => {
    const h = (await api.snapshot(Helpers, ctx))?.items[String(subtaskId)] as
      | HelperRecord
      | undefined;
    if (!h || h.parentId !== api.conversationId) throw new Error(msg);
    return h;
  };
  return defineExtension({
    name: "carmel-helpers",
    tools: [
      defineTool({
        name: "start_subtask",
        description:
          "Delegate a bounded analysis or web research question to a read-only copy of this agent with isolated context. Give a self-contained task with its constraints. It reads this agent's files and, with network permission, searches or fetches the web; it cannot edit, run commands, use the browser, message, or delegate. Up to four at once, five minutes each. Foreground returns the answer; background=true runs in parallel, then collect each with wait_subtask before finishing. wakeAt (UTC epoch ms) delays a background subtask.",
        parameters: obj({
          name: str({ minLength: 1, maxLength: 100 }),
          task: str({ minLength: 1, maxLength: 16000 }),
          background: opt(bool()),
          wakeAt: opt(num()),
        }),
        replay: "safe",
        executionMode: "sequential",
        execute: async (args, api, ctx) => {
          const enabled = (await api.agent(ctx)).tools.filter((t) => helperReadTools.has(t.name));
          const background = args.background === true;
          const wakeAt = args.wakeAt ?? api.now();
          if ((!background && wakeAt > api.now()) || wakeAt > api.now() + 7 * 86400000)
            throw new Error("Delayed subtasks must be background work and wake within seven days.");
          if (background)
            insertRow(helperHosts, { sessionId: owner.sessionId, updatedAt: Date.now() }, true);
          const helper = await api.commit(async (tx) => {
            const state = await reconcileForegroundHelpers(tx);
            const existing = Object.values(state.items).find((i) => i.callId === api.taskId);
            if (existing) return existing;
            if (Object.values(state.items).filter(isActiveHelper).length >= 4)
              throw new Error("Four subtasks are already active. Wait for one or stop it.");
            const taskId = background
              ? await tx.createTask(Anchor, null, {
                  ownership: { kind: "conversation" },
                  background: true,
                })
              : api.taskId;
            const child = await tx.createConversation({ ownership: { kind: "task", taskId } });
            await configure(tx, child.id, {
              tools: enabled,
              modelTools: enabled,
              extensions: { remove: [HelpersExtensionPlaceholder] },
              instructions: `You are executing the read-only subtask ${args.name}. Complete only the supplied task. Return a concise answer with evidence and uncertainties. You share this agent's readable files and, when enabled, its web search and fetch tools; you have no private filesystem copy. Do not ask the user questions or delegate.`,
            });
            const effectiveWake = Math.max(wakeAt, api.now());
            const record: HelperRecord = {
              ...owner,
              callId: api.taskId,
              id: child.id,
              parentId: api.conversationId,
              name: args.name,
              task: args.task,
              background,
              createdAt: api.now(),
              wakeAt: effectiveWake,
              deadline: effectiveWake + 300000,
              status: wakeAt > api.now() ? "sleeping" : "working",
              ...(background
                ? {
                    reporterId: await tx.createTask(
                      Reporter,
                      { ...owner, helperId: child.id },
                      { ownership: { kind: "conversation" }, background: true },
                    ),
                  }
                : {}),
            };
            state.items[String(child.id)] = record;
            return { ...record };
          }, ctx);
          await api.details({ conversationId: helper.id, sessionId: owner.sessionId }, ctx);
          if (background)
            return textOut(
              JSON.stringify({
                subtaskId: helper.id,
                status: helper.status,
                link: subtaskPath(owner, helper.id),
              }),
            );
          const resolveOutcome = await runHelperChild(
            api,
            helper,
            `helper:${api.taskId}`,
            ctx,
            "The subtask stopped without an answer.",
          );
          return textOut(
            await api.commit(
              async (tx) =>
                Object.assign((await helperEntry(tx, helper.id))!, await resolveOutcome(tx)).answer,
              ctx,
            ),
          );
        },
      }),
      defineTool({
        name: "wait_subtask",
        description:
          "Wait for a selected background subtask and return its answer. Join every background subtask before reporting the parent task complete; do not poll in a loop.",
        parameters: obj({ subtaskId: num() }),
        replay: "safe",
        async execute(args, api, ctx) {
          let h = await requireOwned(api, ctx, args.subtaskId, "Select a subtask of this task.");
          if (h.reporterId) await api.waitForTask(h.reporterId as TaskId, ctx);
          h = (await api.snapshot(Helpers, ctx))!.items[String(args.subtaskId)]!;
          if (h.uncollected)
            await api.commit(async (tx) => {
              delete (await helperEntry(tx, h.id))!.uncollected;
            }, ctx);
          return textOut(JSON.stringify({ subtaskId: h.id, status: h.status, answer: h.answer }));
        },
      }),
      defineTool({
        name: "list_subtasks",
        description: "List this task's subtasks and their answers or progress.",
        parameters: obj({}),
        replay: "safe",
        execute: async (_args, api, ctx) =>
          textOut(
            JSON.stringify(
              Object.values((await api.snapshot(Helpers, ctx))?.items ?? {}).filter(
                (h) => h.parentId === api.conversationId,
              ),
            ),
          ),
      }),
      defineTool({
        name: "stop_subtask",
        description: "Stop a selected subtask, including a subtask waiting to wake later.",
        parameters: obj({ subtaskId: num() }),
        replay: "unsafe",
        execute: async (args, api, ctx) => {
          const h = await requireOwned(
            api,
            ctx,
            args.subtaskId,
            "Select a subtask of this conversation.",
          );
          const status = await withPiSession(owner.sessionId, (pi) => stopHelper(pi, h.id));
          return textOut(`Subtask status: ${status}.`);
        },
      }),
      defineTool({
        name: "send_subtask_update",
        description: "Send a steering update to a selected active subtask.",
        parameters: obj({ subtaskId: num(), text: str({ minLength: 1, maxLength: 16000 }) }),
        replay: "unsafe",
        execute: async (args, api, ctx) => {
          const h = await requireOwned(
            api,
            ctx,
            args.subtaskId,
            "Select an active subtask of this conversation.",
          );
          if (h.status !== "working" && h.status !== "sleeping")
            throw new Error("Select an active subtask of this conversation.");
          if (h.status === "sleeping") {
            await api.commit(
              async (tx) =>
                void ((await helperEntry(tx, h.id))!.task += `\n\nUpdate: ${args.text}`),
              ctx,
            );
          } else {
            await (await api.conversation(h.id as ConversationId, ctx))!.submit(
              {
                type: "input",
                content: args.text,
                whenBusy: "steer",
                requestId: `helper-update:${api.taskId}`,
              },
              ctx,
            );
          }
          return textOut("Update sent.");
        },
      }),
    ],
  });
}

export const readHelpers = (session: PiSession) =>
  session.native.commit(
    async (tx) =>
      Object.values((await reconcileForegroundHelpers(tx)).items).map((h) => ({ ...h })),
    BACKGROUND_CONTEXT,
  );

export async function stopHelper(session: PiSession, helperId: number) {
  const h = (await readHelpers(session)).find((i) => i.id === helperId);
  if (!h) throw new Error("Subtask not found.");
  if (!isActiveHelper(h)) return h.status;
  session.registry.install(helperTasks);
  if (h.reporterId) await session.native.abortTask(h.reporterId as TaskId, BACKGROUND_CONTEXT);
  await (
    await session.native.conversation(h.id as ConversationId, BACKGROUND_CONTEXT)
  )?.abort(BACKGROUND_CONTEXT);
  if (h.reporterId) await session.native.waitForTask(h.reporterId as TaskId, BACKGROUND_CONTEXT);
  await session.native.commit(
    async (tx) => void ((await helperEntry(tx, h.id))!.status = "stopped"),
    BACKGROUND_CONTEXT,
  );
  updateRows(helperHosts, { updatedAt: Date.now() }, eq(helperHosts.sessionId, session.id));
  return "stopped";
}

type HeldHost = {
  session: PiSession;
  cleanups: Array<() => Promise<void>>;
  agentRevision?: number;
};
const held = new Map<string, HeldHost>();
const preparing = new Set<string>();
let hostLoop: WakeLoop | undefined;
let stopped = false;

export async function retainHelperHost(
  session: PiSession,
  execution: ReturnType<typeof createServerExecution>,
) {
  if (stopped || !(await readHelpers(session)).some(isActiveBg)) return false;
  let host = held.get(session.id);
  if (!host) {
    const row = byId(sessions, session.id);
    host = {
      session: await openPiSession(session.id),
      cleanups: [],
      agentRevision: row ? readVisibleAgent(row.userId, row.agentId)?.updatedAt : undefined,
    };
    held.set(session.id, host);
  }
  host.cleanups.push(() => execution.cleanup(BACKGROUND_CONTEXT));
  db.insert(helperHosts)
    .values({ sessionId: session.id, updatedAt: Date.now() })
    .onConflictDoUpdate({
      target: helperHosts.sessionId,
      set: { error: null, updatedAt: Date.now() },
    })
    .run();
  return true;
}

async function configureHost(host: HeldHost) {
  const row = byId(sessions, host.session.id);
  if (!row) throw new Error("The subtask's session is unavailable.");
  const agent = readVisibleAgent(row.userId, row.agentId);
  if (!agent) throw new Error("This agent is no longer available. Stop its subtasks.");
  const model = await resolveRunModel(row.userId, row.modelRefId, row.thinkingLevel);
  if (!model.ok) throw new Error("Configure the session's model, then resume its subtasks.");
  const execution = createServerExecution(agent, undefined, row.userId, row.id);
  try {
    await execution.prepare();
    const tools = execution
      .resolveTools(createSessionSearchTools(row))
      .filter((t) => helperReadTools.has(t.name));
    const carmel = defineExtension({
      name: "carmel",
      tools,
      sections: [
        section(
          "system",
          () => agent.systemPrompt || "You are a helpful read-only research assistant.",
          { tag: false },
        ),
        section("model", () => modelInstruction(model.value.model), { tag: false }),
        section("links", () => carmelLinkInstructions(agent.id), { tag: false }),
      ],
    });
    const extensions = [
      fitToolImages,
      execution.guards(tools),
      carmel,
      helperTasks,
      createHelperExtension({ sessionId: row.id, userId: row.userId, agentId: row.agentId }),
    ];
    for (const ext of extensions) host.session.registry.install(ext);
    host.session.models = model.value.modelRuntime;
    host.session.env = execution.env;
    host.session.settings = {
      extensions,
      retry: { maxRetries: 2 },
      compaction: compactionSettingsForWindow(model.value.model.contextWindow),
    };
    for (const h of await readHelpers(host.session)) {
      if (!isActiveBg(h)) continue;
      await (
        await host.session.native.conversation(h.id as ConversationId, BACKGROUND_CONTEXT)
      )?.configure(
        {
          model: { provider: model.value.model.provider, modelId: model.value.model.id },
          tools,
          modelTools: tools,
          extensions: [carmel, helperTasks],
        },
        BACKGROUND_CONTEXT,
      );
    }
    host.agentRevision = agent.updatedAt;
    host.cleanups.push(() => execution.cleanup(BACKGROUND_CONTEXT));
  } catch (error) {
    await execution.cleanup(BACKGROUND_CONTEXT);
    throw error;
  }
}

async function releaseHost(sessionId: string, clearRow = false) {
  if (clearRow) deleteRows(helperHosts, eq(helperHosts.sessionId, sessionId));
  const host = held.get(sessionId);
  if (!host) return;
  held.delete(sessionId);
  await closePiSession(host.session);
  await Promise.allSettled(host.cleanups.map((fn) => fn()));
}

export async function resumeHelperHost(sessionId: string) {
  if (stopped || preparing.has(sessionId) || getActiveAgentRunForSessionId(sessionId)) return;
  preparing.add(sessionId);
  try {
    let host = held.get(sessionId);
    if (!host) {
      host = { session: await openPiSession(sessionId), cleanups: [] };
      held.set(sessionId, host);
      if (await piSessionHasPendingWork(host.session))
        throw new Error(
          "Resume or stop the unfinished parent conversation before recovering its subtasks.",
        );
      if (!(await readHelpers(host.session)).some(isActiveBg)) return releaseHost(sessionId, true);
      await configureHost(host);
    }
    const row = byId(sessions, sessionId);
    const agent = row ? readVisibleAgent(row.userId, row.agentId) : undefined;
    if (!agent) throw new Error("This agent is no longer available. Stop its subtasks.");
    if (host.agentRevision !== undefined && host.agentRevision !== agent.updatedAt)
      await configureHost(host);
    host.session.native.resume();
    const inspection = await host.session.native.inspect(BACKGROUND_CONTEXT);
    if (inspection.tasks.some((t) => t.state.kind === "blocked"))
      throw new Error(
        "A helper task is blocked. Inspect it, then stop it or retry after fixing its configuration.",
      );
    if (!inspection.tasks.length && !inspection.submissions.length)
      await releaseHost(sessionId, true);
    else setHostError(sessionId, null);
  } catch (error) {
    setHostError(sessionId, errorMessage(error, "Unable to recover helpers."));
    await releaseHost(sessionId);
  } finally {
    preparing.delete(sessionId);
  }
}

export function startHelperHosts() {
  if (hostLoop) return;
  stopped = false;
  hostLoop = startWakeLoop({
    topics: ["subtasks", "sessions", "workspace"],
    sweepMs: 60_000,
    run() {
      const rows = findAll(helperHosts).filter((r) => !r.error);
      for (const r of rows)
        void resumeHelperHost(r.sessionId).catch((e) =>
          console.warn("Helper host resume failed:", errorMessage(e)),
        );
      return rows.length ? Date.now() + 5_000 : undefined;
    },
    onError: (e) => console.warn("Helper host poll failed:", errorMessage(e)),
  });
}

export function pauseHelperHosts() {
  stopped = true;
  hostLoop?.stop();
  hostLoop = undefined;
}

export async function shutdownHelperHosts() {
  pauseHelperHosts();
  await Promise.allSettled([...held.keys()].map((id) => releaseHost(id)));
}

export async function stopAllHelpers(sessionId: string) {
  const pi = await openPiSession(sessionId);
  try {
    pi.registry.install(helperTasks);
    for (const h of await readHelpers(pi)) if (isActiveHelper(h)) await stopHelper(pi, h.id);
    deleteRows(helperHosts, eq(helperHosts.sessionId, sessionId));
  } finally {
    await closePiSession(pi);
    await releaseHost(sessionId);
  }
}
