import type { Op } from "@earendil-works/chord/delta";
import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { WatchHandle } from "@earendil-works/chord/watch";
import type { ResolvedReferences } from "../../services/prompt-references.ts";
import type { UserRequestReceipt } from "@carmel-agent/shared";
import type { ImageContent, Models } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  defineExtension,
  GenerationTask,
  hook,
  type RunEnd,
  section,
  ConversationTranscript,
  type AgentChange,
  type ConversationView,
  type EntryRecord,
  type LiveState,
  type Extension,
  type HarnessSettings,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { fitImages } from "@earendil-works/pi-durable/images/fit";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { imageProcessor } from "./tools.ts";
import { piSessionHasPendingWork, type PiSession } from "../../services/pi-session-storage.ts";

export type PiRunOptions = {
  models: Models;
  agent: AgentChange;
  tools?: ToolRegistration[];
  env?: ExecutionEnv;
  extensions?: Extension[];
  sections?: Record<string, string | undefined>;
  settings?: HarnessSettings;
};

export type RunChange =
  | { type: "state"; value: ConversationView; ops: readonly Op[] }
  | { type: "message_end"; entry: EntryRecord };

export class PiRun {
  private stream!: WatchHandle<ConversationView>;
  private lastEntryId = 0;
  private lastEnd?: RunEnd;
  private readonly listeners = new Set<(event: RunChange) => void | Promise<void>>();
  private constructor(
    readonly session: PiSession,
    private readonly context: Context,
  ) {}

  static async open(session: PiSession, options: PiRunOptions, context: Context) {
    const run = new PiRun(session, context);
    session.models = options.models;
    session.env = options.env;
    const extensions = [
      ...(options.extensions ?? []),
      defineExtension({
        name: "carmel",
        hooks: [
          hook(GenerationTask, {
            onRunEnd(end, api) {
              if (api.conversationId === session.conversation.id) run.lastEnd = end;
            },
          }),
        ],
        tools: options.tools ?? [],
        sections: Object.entries(options.sections ?? {}).map(([k, v]) =>
          section(k, () => v, { tag: false }),
        ),
      }),
    ];
    for (const ext of extensions) session.registry.install(ext);
    session.settings = { ...options.settings, extensions };
    if (!(await session.native.snapshot(AgentDoc, session.conversation.id, context))?.model)
      await session.conversation.configure(options.agent, context);
    await run.attach();
    return run;
  }

  get snapshot() {
    return this.stream.value;
  }

  observe(listener: (event: RunChange) => void | Promise<void>) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  async attach() {
    await this.stream?.stop();
    const conv = this.session.conversation;
    const transcript = new ConversationTranscript((q, limit, ctx) =>
      conv.entries(q, limit, undefined, ctx),
    );
    this.stream = await conv.watch(this.context);
    transcript.merge(this.stream.value);
    const initialEntryId = (this.lastEntryId = transcript.newest ?? 0);
    let first = true;
    this.stream.start(async (call) => {
      if (call.kind !== "value") return;
      let view = transcript.merge(call.value);
      while (initialEntryId === 0 && view.items[0]?.kind === "earlier")
        view = await transcript.loadEarlier(this.context);
      for (let gap; (gap = view.items.find((item) => item.kind === "gap"));)
        view = await transcript.fillGap(gap, this.context);
      for (const item of view.items) {
        if (item.kind !== "entry" || item.entry.id <= this.lastEntryId) continue;
        this.lastEntryId = item.entry.id;
        await this.emit({ type: "message_end", entry: item.entry });
      }
      await this.emit({
        type: "state",
        value: call.value,
        ops: first ? [["r", call.value as unknown as JsonValue]] : call.ops,
      });
      first = false;
    });
  }

  private async emit(change: RunChange) {
    for (const listener of this.listeners) await listener(change);
  }

  private nextIdleView() {
    this.lastEnd = undefined;
    let off = () => {};
    const done = new Promise<void>((resolve) => {
      off = this.observe((e) => {
        if (e.type === "state" && !(e.value.docs["pi.live"] as LiveState | undefined)?.run)
          resolve();
      });
    });
    const res = Promise.race([
      done,
      this.stream.closed.then(() => {
        throw new Error("Pi Durable conversation watch closed before the run ended.");
      }),
    ]).finally(off);
    void res.catch(() => {});
    return res;
  }

  hasPending(_context?: Context) {
    return piSessionHasPendingWork(this.session);
  }

  private async unlessParked<T>(wait: (context: Context) => Promise<T>, context: Context) {
    let resolvePark!: () => void;
    const parkPromise = new Promise<void>((r) => (resolvePark = r));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const live = this.stream.value.docs["pi.live"] as LiveState | undefined;
      if (!live?.run || !live.tools?.some((s) => s.status === "sleeping" || s.status === "waiting"))
        return;
      if (this.session.native.wake().active)
        timer ??= setTimeout(() => ((timer = undefined), check()), 50);
      else resolvePark();
    };
    const off = this.observe((e) => {
      if (e.type === "state") check();
    });
    check();
    const stop = new AbortController();
    try {
      return await Promise.race([
        wait(withAbortSignal(stop.signal, context)).then((value) => ({ value })),
        parkPromise.then(() => undefined),
      ]);
    } finally {
      off();
      clearTimeout(timer);
      stop.abort();
    }
  }

  async resume(context: Context) {
    if (!(await this.hasPending(context))) return;
    const delivered = this.nextIdleView();
    if (await this.unlessParked((ctx) => this.session.conversation.waitForIdle(ctx), context)) {
      await delivered;
      this.checkRunEnd();
    }
  }

  async prompt(
    text: string,
    images: ImageContent[] | undefined,
    context: Context,
    resolved?: ResolvedReferences,
    delivery?: {
      requestId: string;
      receipt?: UserRequestReceipt;
      onSubmitted?: (entryId?: string) => void;
      source?: Record<string, JsonValue>;
    },
  ) {
    await this.resume(context);
    const ref = images?.length
      ? (await this.session.native.snapshot(AgentDoc, this.session.conversation.id, context))?.model
      : undefined;
    const fittedRes = images?.length
      ? await fitImages(
          images,
          imageLimits(ref && this.session.models.getModel(ref.provider, ref.modelId)),
          imageProcessor,
        )
      : undefined;
    const fitted =
      fittedRes && fittedRes.kind !== "unchanged"
        ? {
            images: fittedRes.content.filter((p) => p.type === "image"),
            notes: fittedRes.notes.join(" "),
          }
        : undefined;
    if (fitted) images = fitted.images;
    const hidden = [resolved?.context, fitted?.notes].filter(Boolean).join("\n\n");
    const entry = delivery?.receipt
      ? {
          kind: "carmel.user-request-response",
          data: { carmelUserRequestReceipt: delivery.receipt } as unknown as JsonValue,
        }
      : resolved?.references.length || (fitted?.notes && !delivery?.source)
        ? {
            kind: "carmel.referenced-input",
            data: {
              carmelDisplayText: text,
              carmelReferences: resolved?.references ?? [],
              ...delivery?.source,
            } as unknown as JsonValue,
          }
        : delivery?.source
          ? {
              kind:
                delivery.source.origin === "background"
                  ? "carmel.background-input"
                  : "carmel.home-input",
              data: delivery.source,
            }
          : undefined;
    const delivered = this.nextIdleView();
    const submission = await this.session.conversation.submit(
      {
        type: "input",
        ...(delivery ? { requestId: delivery.requestId } : {}),
        content:
          hidden || images?.length
            ? [
                { type: "text", text },
                ...(hidden ? [{ type: "text" as const, text: hidden }] : []),
                ...(images ?? []),
              ]
            : text,
        ...(entry ? { entry } : {}),
        whenBusy: "reject",
      },
      context,
    );
    const admitted = delivery ? await submission.status(context) : undefined;
    delivery?.onSubmitted?.(
      admitted?.status === "placed" ? `durable:${admitted.entry}` : undefined,
    );
    const answer = await this.unlessParked((ctx) => submission.wait(ctx), context);
    if (!answer) return;
    if (!admitted || admitted.status === "queued" || admitted.status === "placed") await delivered;
    this.checkRunEnd(answer.value.status === "unanswered" ? answer.value : undefined);
  }

  private checkRunEnd(submission?: { reason: string; detail?: unknown }) {
    const failure = this.lastEnd?.kind === "unanswered" ? this.lastEnd : submission;
    if (failure && failure.reason !== "aborted" && failure.reason !== "model_error")
      throw new Error(
        `Pi Durable could not answer the input: ${failure.reason}${failure.detail ? ` (${JSON.stringify(failure.detail)})` : ""}`,
      );
  }

  async close() {
    await this.stream.stop();
    this.listeners.clear();
  }
}
