import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { resolveCarmelLinks } from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { imBindings, imInbox, imIntegrations, imOutbox, imSetups } from "../db/im-schema.ts";
import { homeEvents, issues } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { errorMessage } from "../errors.ts";
import { carmelPublicBaseUrl } from "../runtime/carmel-links.ts";
import { getActiveAgentRunForSession } from "../runtime/run-stream.ts";
import { clearHome, readHome, resetHome } from "../services/agent-homes.ts";
import {
  admitHomeInput,
  dispatchHome,
  queuedHomeInputs,
  stopHome,
} from "../services/home-events.ts";
import { startWakeLoop, type WakeLoop } from "../wake-loop.ts";
import {
  createImTransport,
  ImProviderError,
  splitImText,
  type ImIncoming,
  type ImTransport,
} from "./platform.ts";
import {
  assertImAccess,
  completeImPair,
  enqueueImMessage,
  failImAccess,
  finishSetup,
  integrationCredential,
  pollImQr,
  setupState,
  type IntegrationRecord,
} from "./service.ts";

type Connection = { version: string; transport: ImTransport };

const HELP_TEXT =
  "Talk here or in Carmel: both use Home.\n/new — new context, retain history and jobs\n/clear — clear Home history, retain memory and jobs\n/stop — stop Home and clear pending messages across channels\n/status — connection and Home queue\n/web — open Home\n/help — commands";

const CONTROL_COMMANDS = new Set([
  "help",
  "status",
  "web",
  "new",
  "clear",
  "stop",
  "start",
  "pair",
]);
const patchOutbox = (oid: string, patch: Partial<typeof imOutbox.$inferInsert>) =>
  db.update(imOutbox).set(patch).where(eq(imOutbox.id, oid)).run();
const patchInbox = (iid: string, patch: Partial<typeof imInbox.$inferInsert>) =>
  db.update(imInbox).set(patch).where(eq(imInbox.id, iid)).run();

export function imSessionLink(agentId: string, sessionId?: string) {
  const path = sessionId
    ? `/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}`
    : `/agents/${encodeURIComponent(agentId)}/home`;
  const base = carmelPublicBaseUrl();
  return base ? `${base}${path}` : path;
}

function activeIntegration(integrationId: string) {
  const row = db.select().from(imIntegrations).where(eq(imIntegrations.id, integrationId)).get();
  if (!row?.enabled) return;
  try {
    assertImAccess(row.userId, row.agentId);
    return row;
  } catch {
    failImAccess(row);
    return;
  }
}

export async function receiveImMessage(integrationId: string, event: ImIncoming) {
  const integration = activeIntegration(integrationId);
  const binding = db
    .select()
    .from(imBindings)
    .where(eq(imBindings.integrationId, integrationId))
    .get();
  if (
    !integration ||
    !binding ||
    binding.senderId !== event.senderId ||
    binding.chatId !== event.chatId
  )
    return;
  const command = /^\/(\w+)(?:@\w+)?(?:\s|$)/.exec(event.text.trim())?.[1]?.toLowerCase();
  const inboxId = id("im_input");
  const home = readHome(integration.userId, integration.agentId);
  const queued = home ? queuedHomeInputs(home.sessionId) : 0;
  const control = Boolean(command && CONTROL_COMMANDS.has(command));
  const tooLarge = event.text.length > 100_000 || event.imageKeys.length > 5;
  let admissionError: string | undefined;
  const inserted = db.transaction(() => {
    const res = db
      .insert(imInbox)
      .values({
        id: inboxId,
        integrationId,
        eventId: event.eventId,
        prompt: { text: tooLarge ? "" : event.text },
        imageKeys: tooLarge ? [] : event.imageKeys,
        messageId: event.messageId,
        status: control || tooLarge ? "done" : "queued",
        createdAt: now(),
      })
      .onConflictDoNothing()
      .run();
    if (!res.changes || control || tooLarge) return res;
    try {
      const admitted = admitHomeInput(integration.userId, integration.agentId, {
        sourceKey: `im:${integrationId}:${event.eventId}`,
        prompt: { text: event.text },
        origin: "im",
        integrationId,
        preparing: event.imageKeys.length > 0,
      });
      patchInbox(inboxId, { homeEventId: admitted.id, sessionId: admitted.sessionId });
    } catch (error) {
      admissionError = errorMessage(error, "Cannot queue this message.");
      patchInbox(inboxId, { status: "done" });
    }
    return res;
  });
  if (!inserted.changes) return;
  const reply = (text: string) =>
    enqueueImMessage(integrationId, text, `input:${event.eventId}:ack`, false);
  if (tooLarge)
    return void reply("Please send at most 100,000 characters and five images per message.");
  if (admissionError) return void reply(admissionError);
  const active = home ? getActiveAgentRunForSession(integration.userId, home.sessionId) : undefined;
  const runHomeAction = async (
    action: () => Promise<unknown>,
    busyMsg: string,
    doneMsg: string,
    errMsg: string,
  ) => {
    if (active || queued) return reply(busyMsg);
    try {
      if (home) await action();
      reply(doneMsg);
    } catch (e) {
      reply(errorMessage(e, errMsg));
    }
  };
  const handlers: Record<string, () => Promise<unknown> | unknown> = {
    help: () => reply(HELP_TEXT),
    start: () => reply(HELP_TEXT),
    pair: () => reply(HELP_TEXT),
    stop: async () => {
      if (home) await stopHome(integration.userId, integration.agentId);
      reply(
        "Home stopped. Pending Home messages across channels cleared; background jobs continue.",
      );
    },
    new: () =>
      runHomeAction(
        () => resetHome(integration.userId, integration.agentId),
        "Finish or stop the current Home reply and pending messages before starting a new context.",
        "Fresh Home context. Earlier history, saved memory, and background jobs are retained.",
        "Cannot reset Home.",
      ),
    clear: () =>
      runHomeAction(
        () => clearHome(integration.userId, integration.agentId),
        "Finish or stop the current Home reply and pending messages before clearing history.",
        "Home history cleared. Saved memory and background jobs are retained.",
        "Cannot clear Home.",
      ),
    status: () => {
      const work = db
        .select({ status: issues.status })
        .from(issues)
        .where(and(eq(issues.userId, integration.userId), eq(issues.agentId, integration.agentId)))
        .all();
      reply(
        `${integration.botName}: ${integration.status}. Home ${active ? "replying" : "idle"}. ${queued} pending message(s). ${work.filter((i) => i.status === "in_progress").length} issue(s) running, ${work.filter((i) => ["in_review", "needs_input", "blocked"].includes(i.status)).length} need attention.`,
      );
    },
    web: () => reply(imSessionLink(integration.agentId)),
  };
  if (command && handlers[command]) return void (await handlers[command]!());
  if (queued || active)
    reply("Message queued in Home. /stop clears pending Home messages across channels.");
}

export function recoverImWork() {
  db.update(imOutbox)
    .set({
      status: "uncertain",
      error: "Server restarted during delivery. Check the chat before resending.",
    })
    .where(eq(imOutbox.status, "sending"))
    .run();
}

export class ImManager {
  private connections = new Map<string, Connection>();
  private working = new Set<string>();
  private jobs = new Set<Promise<unknown>>();
  private loop?: WakeLoop;
  private stopped = false;
  constructor(private transportFactory = createImTransport) {}

  start() {
    if (this.loop) return;
    this.stopped = false;
    recoverImWork();
    this.loop = startWakeLoop({
      topics: ["integrations", "workspace", "homes"],
      sweepMs: 60_000,
      run: () => this.tick(),
      onError: (e) => console.warn("IM manager tick failed:", errorMessage(e)),
    });
  }

  stop() {
    this.stopped = true;
    this.loop?.stop();
    this.loop = undefined;
    for (const c of this.connections.values()) c.transport.stop();
    this.connections.clear();
  }

  async drain() {
    await Promise.allSettled(this.jobs);
  }

  private dropConnection(key: string) {
    this.connections.get(key)?.transport.stop();
    this.connections.delete(key);
  }

  private launch(key: string, job: () => Promise<unknown>) {
    if (this.working.has(key) || this.stopped) return;
    this.working.add(key);
    const pending = job()
      .catch(() => {})
      .finally(() => {
        this.working.delete(key);
        this.jobs.delete(pending);
      });
    this.jobs.add(pending);
  }

  async tick(): Promise<number | undefined> {
    if (this.stopped) return undefined;
    let nextDueAt: number | undefined;
    const trackDue = (at: number) => {
      if (nextDueAt === undefined || at < nextDueAt) nextDueAt = at;
    };
    const currentNow = now();
    const desired = new Set<string>();
    for (const setup of db
      .select()
      .from(imSetups)
      .where(inArray(imSetups.status, ["authorizing", "pairing"]))
      .all()) {
      if (setup.expiresAt <= currentNow) {
        finishSetup(setup.id, "expired");
        continue;
      }
      try {
        assertImAccess(setup.userId, setup.agentId);
      } catch {
        finishSetup(setup.id, "cancelled");
        continue;
      }
      trackDue(setup.expiresAt);
      if (setup.status === "authorizing") {
        if (setup.nextPollAt <= currentNow)
          this.launch(`qr:${setup.id}`, () =>
            pollImQr(setup).catch(() =>
              finishSetup(
                setup.id,
                "error",
                "Registration failed. Retry or connect an existing app.",
              ),
            ),
          );
        else trackDue(setup.nextPollAt);
        continue;
      }
      const key = `setup:${setup.id}`;
      desired.add(key);
      if (!this.connections.has(key)) {
        let state;
        try {
          state = setupState(setup);
        } catch {
          finishSetup(
            setup.id,
            "error",
            "Cannot decrypt setup credentials. Check CARMEL_SECRET_KEY and start setup again.",
          );
          continue;
        }
        if (!state.credential) continue;
        this.connect(key, setup.id, {
          platform: setup.platform,
          credential: state.credential,
          offset: setup.offset,
          receive: async (event) => {
            if (completeImPair(setup.id, event)) this.dropConnection(key);
          },
          checkpoint: (offset) =>
            db.update(imSetups).set({ offset }).where(eq(imSetups.id, setup.id)).run(),
          health: (error) =>
            db
              .update(imSetups)
              .set({ error: error ?? null })
              .where(and(eq(imSetups.id, setup.id), eq(imSetups.status, "pairing")))
              .run(),
        });
      }
    }
    for (const row of db
      .select()
      .from(imIntegrations)
      .where(eq(imIntegrations.enabled, true))
      .all()) {
      if (!activeIntegration(row.id)) continue;
      const key = `integration:${row.id}`;
      desired.add(key);
      const version = String(row.updatedAt);
      if (this.connections.get(key)?.version !== version) {
        this.dropConnection(key);
        try {
          this.connect(key, version, {
            platform: row.platform,
            credential: integrationCredential(row.id),
            offset: row.offset,
            receive: (event) => receiveImMessage(row.id, event),
            checkpoint: (offset) =>
              db.update(imIntegrations).set({ offset }).where(eq(imIntegrations.id, row.id)).run(),
            health: (error) => {
              if (this.connections.get(key)?.version !== version) return;
              db.update(imIntegrations)
                .set({ status: error ? "error" : "connected", error: error ?? null })
                .where(eq(imIntegrations.id, row.id))
                .run();
            },
          });
        } catch {
          db.update(imIntegrations)
            .set({
              status: "error",
              error: "Cannot decrypt messaging credentials. Check CARMEL_SECRET_KEY.",
            })
            .where(eq(imIntegrations.id, row.id))
            .run();
        }
      }
      if (this.connections.has(key)) {
        this.launch(`inbox:${row.id}`, () => this.runNext(row));
        this.launch(`outbox:${row.id}`, () => this.flushOutbox(row.id));
      }
    }
    for (const key of this.connections.keys()) if (!desired.has(key)) this.dropConnection(key);
    const nextOutbox = db
      .select({ nextAttemptAt: sql<number | null>`min(${imOutbox.nextAttemptAt})` })
      .from(imOutbox)
      .where(and(eq(imOutbox.status, "pending"), gt(imOutbox.nextAttemptAt, currentNow)))
      .get();
    if (nextOutbox?.nextAttemptAt) trackDue(nextOutbox.nextAttemptAt);
    return nextDueAt;
  }

  private connect(key: string, version: string, options: Parameters<typeof createImTransport>[0]) {
    const transport = this.transportFactory(options);
    this.connections.set(key, { version, transport });
    void transport
      .start()
      .catch(() =>
        options.health(
          "Cannot connect to the messaging service. Check credentials, permissions, and event subscriptions.",
        ),
      );
  }

  async flushOutbox(integrationId: string) {
    const rows = db
      .select()
      .from(imOutbox)
      .where(and(eq(imOutbox.integrationId, integrationId), eq(imOutbox.status, "pending")))
      .orderBy(asc(imOutbox.createdAt), asc(sql`rowid`))
      .limit(10)
      .all();
    for (const delivery of rows) {
      if (delivery.nextAttemptAt > now()) return;
      const canDeliver = () => {
        const current = activeIntegration(integrationId);
        return Boolean(current && (!delivery.proactive || current.proactive));
      };
      const binding = db
        .select()
        .from(imBindings)
        .where(eq(imBindings.integrationId, integrationId))
        .get();
      if (!canDeliver() || !binding) {
        patchOutbox(delivery.id, {
          status: "cancelled",
          error: "Messaging is no longer available.",
        });
        continue;
      }
      const transport = this.connections.get(`integration:${integrationId}`)?.transport;
      if (!transport || this.stopped) return;
      const chunks = splitImText(resolveCarmelLinks(delivery.text, carmelPublicBaseUrl()));
      const providerIds = [...delivery.providerIds];
      for (let i = delivery.nextChunk; i < chunks.length; i++) {
        if (!canDeliver() || this.stopped) return;
        patchOutbox(delivery.id, { status: "sending" });
        try {
          providerIds[i] = await transport.send(
            binding.chatId,
            chunks[i],
            `${delivery.id}:${i}`,
            providerIds[i],
          );
          patchOutbox(delivery.id, {
            status: i + 1 === chunks.length ? "sent" : canDeliver() ? "pending" : "cancelled",
            providerIds,
            nextChunk: i + 1,
            error: null,
          });
        } catch (error) {
          const attempts = delivery.attempts + 1;
          const retry =
            error instanceof ImProviderError && error.retryAfterMs !== undefined && attempts < 8;
          patchOutbox(delivery.id, {
            attempts,
            status:
              error instanceof ImProviderError && error.uncertain
                ? "uncertain"
                : retry
                  ? "pending"
                  : "failed",
            error: error instanceof ImProviderError ? error.message : "Cannot deliver the message.",
            nextAttemptAt:
              now() +
              (retry ? Math.max(error.retryAfterMs!, Math.min(300_000, 1000 * 2 ** attempts)) : 0),
          });
          return;
        }
      }
    }
  }

  private async runNext(snapshot: IntegrationRecord) {
    while (true) {
      const input = db
        .select()
        .from(imInbox)
        .where(and(eq(imInbox.integrationId, snapshot.id), eq(imInbox.status, "queued")))
        .orderBy(asc(imInbox.createdAt), asc(sql`rowid`))
        .get();
      if (!input) return;
      const event = input.homeEventId
        ? db.select().from(homeEvents).where(eq(homeEvents.id, input.homeEventId)).get()
        : undefined;
      if (!event) {
        patchInbox(input.id, { status: "interrupted" });
        continue;
      }
      if (event.status === "preparing") {
        try {
          const transport = this.connections.get(`integration:${snapshot.id}`)?.transport;
          if (!transport) return;
          const images = [];
          for (const key of input.imageKeys)
            images.push(await transport.image(key, input.messageId ?? undefined));
          if (!activeIntegration(snapshot.id) || this.stopped) return;
          db.update(homeEvents)
            .set({ prompt: { ...input.prompt, images }, status: "queued" })
            .where(and(eq(homeEvents.id, event.id), eq(homeEvents.status, "preparing")))
            .run();
        } catch {
          db.update(homeEvents)
            .set({
              status: "failed",
              error: "Cannot download this image. Send it again.",
              finishedAt: now(),
            })
            .where(eq(homeEvents.id, event.id))
            .run();
          patchInbox(input.id, { status: "done" });
          enqueueImMessage(
            snapshot.id,
            "Cannot download this image. Send it again.",
            `image-error:${input.id}`,
            false,
            event.sessionId,
          );
          return;
        }
      }
      await dispatchHome(event.sessionId);
      return;
    }
  }
}

const manager = new ImManager();
export const startImManager = () => manager.start();
export const stopImManager = () => manager.stop();
export const drainImManager = () => manager.drain();
