import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import QRCode from "qrcode";
import type { ImDelivery, ImIntegration, ImPlatform, ImSetup } from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import {
  imBindings,
  imCredentials,
  imInbox,
  imIntegrations,
  imOutbox,
  imSetups,
} from "../db/im-schema.ts";
import { homeEvents, users } from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { protectSecret, revealSecret } from "../security.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import { readHome } from "../services/agent-homes.ts";
import {
  safeFetch,
  validateImCredential,
  type BotIdentity,
  type ImCredential,
  type ImIncoming,
} from "./platform.ts";

export type IntegrationRecord = typeof imIntegrations.$inferSelect;
export type SetupRecord = typeof imSetups.$inferSelect;
export type SetupState = {
  credential?: ImCredential;
  pairToken?: string;
  deviceCode?: string;
  region?: "feishu" | "lark";
  verificationUrl?: string;
  qrDataUrl?: string;
};

const patchSetup = (setupId: string, patch: Partial<typeof imSetups.$inferInsert>) =>
  db.update(imSetups).set(patch).where(eq(imSetups.id, setupId)).run();
const getSetup = (setupId: string) =>
  db.select().from(imSetups).where(eq(imSetups.id, setupId)).get();

export function assertImAccess(userId: string, agentId: string) {
  if (
    !db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get() ||
    !readVisibleAgent(userId, agentId)
  )
    throw new HttpError("Agent not found.", 404);
}

export function encryptIm(value: unknown) {
  if (!process.env.CARMEL_SECRET_KEY)
    throw new HttpError("Set CARMEL_SECRET_KEY before connecting a messaging integration.");
  return protectSecret(JSON.stringify(value))!;
}

export const setupState = (row: SetupRecord): SetupState => JSON.parse(revealSecret(row.state)!);

export function integrationCredential(integrationId: string): ImCredential {
  const row = db
    .select()
    .from(imCredentials)
    .where(eq(imCredentials.integrationId, integrationId))
    .get();
  if (!row) throw new HttpError("Messaging credentials are unavailable.");
  return JSON.parse(revealSecret(row.value)!);
}

export function ownedIntegration(userId: string, agentId: string, integrationId: string) {
  assertImAccess(userId, agentId);
  const row = db.select().from(imIntegrations).where(eq(imIntegrations.id, integrationId)).get();
  if (!row || row.userId !== userId || row.agentId !== agentId)
    throw new HttpError("Integration not found.", 404);
  return row;
}

export function ownedSetup(userId: string, agentId: string, setupId: string) {
  assertImAccess(userId, agentId);
  const row = getSetup(setupId);
  if (!row || row.userId !== userId || row.agentId !== agentId)
    throw new HttpError("Setup not found.", 404);
  if (row.expiresAt <= now() && ["authorizing", "pairing"].includes(row.status)) {
    finishSetup(row.id, "expired");
    return { ...row, status: "expired" as const };
  }
  return row;
}

export function listImIntegrations(userId: string, agentId: string): ImIntegration[] {
  assertImAccess(userId, agentId);
  const homeSessionId = readHome(userId, agentId)?.sessionId;
  return db
    .select({ integration: imIntegrations, binding: imBindings })
    .from(imIntegrations)
    .leftJoin(imBindings, eq(imBindings.integrationId, imIntegrations.id))
    .where(and(eq(imIntegrations.agentId, agentId), eq(imIntegrations.userId, userId)))
    .all()
    .map(({ integration: r, binding }) => ({
      id: r.id,
      agentId: r.agentId,
      platform: r.platform,
      botId: r.botId,
      botName: r.botName,
      enabled: r.enabled,
      proactive: r.proactive,
      notificationDefault: r.notificationDefault,
      status: r.enabled ? r.status : "disabled",
      error: r.error ?? undefined,
      senderId: binding?.senderId ?? "",
      sessionId: homeSessionId ?? binding?.sessionId ?? undefined,
      updatedAt: r.updatedAt,
    }));
}

export function listImSetups(userId: string, agentId: string): ImSetup[] {
  assertImAccess(userId, agentId);
  const seen = new Set<ImPlatform>();
  return db
    .select()
    .from(imSetups)
    .where(and(eq(imSetups.userId, userId), eq(imSetups.agentId, agentId)))
    .orderBy(desc(imSetups.createdAt))
    .all()
    .filter(
      (r) =>
        !seen.has(r.platform) &&
        (seen.add(r.platform), r.status !== "completed" && r.status !== "cancelled"),
    )
    .map((r) => serializeImSetup(ownedSetup(userId, agentId, r.id)));
}

export function listImDeliveries(
  userId: string,
  agentId: string,
  sessionId?: string,
): ImDelivery[] {
  assertImAccess(userId, agentId);
  return db
    .select({
      id: imOutbox.id,
      platform: imIntegrations.platform,
      status: imOutbox.status,
      error: imOutbox.error,
      createdAt: imOutbox.createdAt,
    })
    .from(imOutbox)
    .innerJoin(imIntegrations, eq(imIntegrations.id, imOutbox.integrationId))
    .where(
      and(
        eq(imIntegrations.agentId, agentId),
        eq(imIntegrations.userId, userId),
        sessionId ? eq(imOutbox.sessionId, sessionId) : undefined,
      ),
    )
    .orderBy(desc(imOutbox.createdAt))
    .limit(50)
    .all()
    .map(({ error, ...row }) => ({ ...row, error: error ?? undefined }));
}

function cancelIntegrationQueues(
  tx: Pick<typeof db, "update">,
  integrationId: string,
  outboxError?: string,
) {
  tx.update(homeEvents)
    .set({ status: "cancelled" })
    .where(
      and(
        eq(homeEvents.integrationId, integrationId),
        inArray(homeEvents.status, ["preparing", "queued"]),
      ),
    )
    .run();
  if (!outboxError) return;
  tx.update(imOutbox)
    .set({ status: "cancelled", error: outboxError })
    .where(and(eq(imOutbox.integrationId, integrationId), eq(imOutbox.status, "pending")))
    .run();
  tx.update(imInbox)
    .set({ status: "interrupted" })
    .where(and(eq(imInbox.integrationId, integrationId), eq(imInbox.status, "queued")))
    .run();
}

export function updateImIntegration(
  userId: string,
  agentId: string,
  integrationId: string,
  patch: { enabled?: boolean; proactive?: boolean; notificationDefault?: boolean },
) {
  const current = ownedIntegration(userId, agentId, integrationId);
  db.transaction((tx) => {
    if (patch.notificationDefault)
      tx.update(imIntegrations)
        .set({ notificationDefault: false })
        .where(and(eq(imIntegrations.agentId, agentId), eq(imIntegrations.userId, userId)))
        .run();
    tx.update(imIntegrations)
      .set({
        ...patch,
        updatedAt: Math.max(now(), current.updatedAt + 1),
        ...(patch.enabled ? { status: "connecting" as const, error: null } : {}),
      })
      .where(eq(imIntegrations.id, integrationId))
      .run();
    if (patch.enabled === false)
      cancelIntegrationQueues(tx, integrationId, "Integration disabled.");
    else if (patch.proactive === false)
      tx.update(imOutbox)
        .set({ status: "cancelled", error: "Proactive messages disabled." })
        .where(
          and(
            eq(imOutbox.integrationId, integrationId),
            eq(imOutbox.proactive, true),
            eq(imOutbox.status, "pending"),
          ),
        )
        .run();
  });
}

export function deleteImIntegration(userId: string, agentId: string, integrationId: string) {
  const current = ownedIntegration(userId, agentId, integrationId);
  cancelSetups(userId, agentId, current.platform);
  cancelIntegrationQueues(db, integrationId);
  db.delete(imIntegrations).where(eq(imIntegrations.id, integrationId)).run();
}

const cancelSetups = (userId: string, agentId: string, platform: ImPlatform) =>
  db
    .update(imSetups)
    .set({ status: "cancelled", state: "{}" })
    .where(
      and(
        eq(imSetups.userId, userId),
        eq(imSetups.agentId, agentId),
        eq(imSetups.platform, platform),
        inArray(imSetups.status, ["authorizing", "pairing"]),
      ),
    )
    .run();

export const finishSetup = (setupId: string, status: ImSetup["status"], error?: string) =>
  patchSetup(setupId, { status, state: "{}", error: error ?? null });

function assertBotAvailable(userId: string, agentId: string, platform: ImPlatform, botId: string) {
  const existing = db
    .select()
    .from(imIntegrations)
    .where(and(eq(imIntegrations.platform, platform), eq(imIntegrations.botId, botId)))
    .get();
  if (existing && (existing.userId !== userId || existing.agentId !== agentId))
    throw new HttpError(
      "This bot is already assigned to another integration. Use a dedicated bot.",
      409,
    );
  const staging = db
    .select()
    .from(imSetups)
    .where(
      and(
        eq(imSetups.platform, platform),
        eq(imSetups.botId, botId),
        eq(imSetups.status, "pairing"),
      ),
    )
    .all();
  if (staging.some((r) => r.expiresAt > now() && (r.userId !== userId || r.agentId !== agentId)))
    throw new HttpError("This bot already has a pending setup. Use a dedicated bot.", 409);
  return existing;
}

export async function beginImConnect(
  userId: string,
  agentId: string,
  platform: ImPlatform,
  credential: ImCredential,
): Promise<ImSetup> {
  assertImAccess(userId, agentId);
  encryptIm({});
  const identity = await validateImCredential(platform, credential);
  assertImAccess(userId, agentId);
  const existing = assertBotAvailable(userId, agentId, platform, identity.id);
  const state: SetupState = { credential, pairToken: randomBytes(24).toString("base64url") };
  const row = createSetup(userId, agentId, platform, "pairing", state, identity);
  if (existing) {
    const binding = db
      .select()
      .from(imBindings)
      .where(eq(imBindings.integrationId, existing.id))
      .get();
    if (binding)
      completeImPair(row.id, {
        senderId: binding.senderId,
        chatId: binding.chatId,
        text: `/pair ${state.pairToken}`,
        eventId: "rotation",
        imageKeys: [],
      });
  }
  return serializeImSetup(getSetup(row.id)!);
}

function createSetup(
  userId: string,
  agentId: string,
  platform: ImPlatform,
  status: ImSetup["status"],
  state: SetupState,
  identity?: BotIdentity,
  expiresAt = now() + 600_000,
  interval = 5000,
) {
  assertImAccess(userId, agentId);
  const row: SetupRecord = {
    id: id("im_setup"),
    userId,
    agentId,
    platform,
    status,
    state: encryptIm(state),
    createdAt: now(),
    botId: identity?.id ?? null,
    botName: identity?.name ?? null,
    offset: 0,
    expiresAt,
    interval,
    nextPollAt: now() + interval,
    error: null,
  };
  db.transaction(() => {
    cancelSetups(userId, agentId, platform);
    db.insert(imSetups).values(row).run();
  });
  return row;
}

const accountBase = (region: "feishu" | "lark") =>
  region === "lark" ? "https://accounts.larksuite.com" : "https://accounts.feishu.cn";

async function registration(
  region: "feishu" | "lark",
  action: string,
  params: Record<string, string> = {},
) {
  let response: Response, result: Record<string, any>;
  try {
    const fetched = await safeFetch(`${accountBase(region)}/oauth/v1/app/registration`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ action, ...params }),
      onNetworkError: () =>
        new HttpError("Cannot reach Feishu/Lark registration. Retry or connect an existing app."),
    });
    response = fetched.response;
    result = JSON.parse(fetched.bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError("Invalid registration response.");
  }
  const pollingState =
    action === "poll" &&
    response.status === 400 &&
    ["authorization_pending", "slow_down", "access_denied", "expired_token"].includes(
      result?.error,
    );
  if (!response.ok && !pollingState)
    throw new HttpError(`Feishu/Lark registration returned HTTP ${response.status}.`);
  return result;
}

export async function beginImQr(userId: string, agentId: string, platform: "feishu" | "lark") {
  assertImAccess(userId, agentId);
  encryptIm({});
  const init = await registration("feishu", "init");
  if (
    init.error ||
    (init.supported_auth_methods?.length && !init.supported_auth_methods.includes("client_secret"))
  )
    throw new HttpError("QR app registration is unavailable. Connect an existing app instead.");
  const begin = await registration("feishu", "begin", {
    archetype: "PersonalAgent",
    auth_method: "client_secret",
    request_user_info: "open_id",
  });
  if (begin.error || !begin.device_code || !begin.verification_uri_complete)
    throw new HttpError("Cannot start QR registration. Connect an existing app instead.");
  const url = new URL(begin.verification_uri_complete);
  if (
    url.protocol !== "https:" ||
    !["feishu.cn", "larksuite.com"].some(
      (d) => url.hostname === d || url.hostname.endsWith(`.${d}`),
    )
  )
    throw new HttpError("Registration returned an unsupported verification URL.");
  assertImAccess(userId, agentId);
  return serializeImSetup(
    createSetup(
      userId,
      agentId,
      platform,
      "authorizing",
      {
        deviceCode: begin.device_code,
        region: "feishu",
        verificationUrl: url.href,
        qrDataUrl: await QRCode.toDataURL(url.href, { width: 256, margin: 2 }),
      },
      undefined,
      now() + Math.min(600, Math.max(1, Number(begin.expire_in) || 600)) * 1000,
      Math.max(5000, Number(begin.interval) * 1000 || 5000),
    ),
  );
}

export async function pollImQr(row: SetupRecord) {
  const state = setupState(row);
  if (!state.deviceCode) return;
  const poll = await registration(state.region ?? "feishu", "poll", {
    device_code: state.deviceCode,
  });
  const active = () => {
    const current = getSetup(row.id);
    if (!current || current.status !== "authorizing" || current.expiresAt <= now()) return false;
    assertImAccess(row.userId, row.agentId);
    return true;
  };
  if (!active()) return;
  if (String(poll.user_info?.tenant_brand).toLowerCase() === "lark" && state.region !== "lark")
    return void patchSetup(row.id, {
      state: encryptIm({ ...state, region: "lark" }),
      nextPollAt: now() + row.interval,
    });
  if (poll.client_id && poll.client_secret) {
    const platform = state.region === "lark" ? "lark" : "feishu";
    const credential = { appId: String(poll.client_id), appSecret: String(poll.client_secret) };
    let identity: BotIdentity = { id: credential.appId, name: credential.appId },
      connectionError: string | null = null;
    try {
      identity = await validateImCredential(platform, credential);
    } catch {
      connectionError =
        "Bot created. Check bot capability, app publishing, permissions, and long-connection event subscriptions, then send the pairing command. Carmel will retry the connection.";
    }
    if (!active()) return;
    assertBotAvailable(row.userId, row.agentId, platform, identity.id);
    patchSetup(row.id, {
      platform,
      botId: identity.id,
      botName: identity.name,
      status: "pairing",
      error: connectionError,
      expiresAt: now() + 600_000,
      state: encryptIm({ credential, pairToken: randomBytes(24).toString("base64url") }),
    });
    return;
  }
  if (poll.error === "access_denied" || poll.error === "expired_token")
    return finishSetup(row.id, poll.error === "access_denied" ? "denied" : "expired");
  if (poll.error && poll.error !== "authorization_pending" && poll.error !== "slow_down")
    return finishSetup(
      row.id,
      "error",
      "Feishu/Lark registration failed. Retry or connect an existing app.",
    );
  const interval = row.interval + (poll.error === "slow_down" ? 5000 : 0);
  patchSetup(row.id, { interval, nextPollAt: now() + interval });
}

export function serializeImSetup(row: SetupRecord): ImSetup {
  const state = ["authorizing", "pairing"].includes(row.status) ? setupState(row) : {},
    pairToken = state.pairToken;
  return {
    id: row.id,
    platform: row.platform,
    status: row.status,
    expiresAt: row.expiresAt,
    verificationUrl: state.verificationUrl,
    qrDataUrl: state.qrDataUrl,
    pairCommand: pairToken ? `/pair ${pairToken}` : undefined,
    botName: row.botName ?? undefined,
    error: row.error ?? undefined,
    botUrl:
      row.status === "pairing"
        ? row.platform === "telegram"
          ? `https://t.me/${encodeURIComponent(row.botName!)}?start=${pairToken}`
          : `https://applink.${row.platform === "lark" ? "larksuite.com" : "feishu.cn"}/client/bot/open?appId=${encodeURIComponent(row.botId!)}`
        : undefined,
  };
}

export function completeImPair(setupId: string, event: ImIncoming): string | undefined {
  const row = getSetup(setupId);
  if (!row || row.status !== "pairing" || row.expiresAt <= now()) return;
  assertImAccess(row.userId, row.agentId);
  const state = setupState(row),
    supplied = /^\/(?:pair|start)(?:@\w+)?\s+([A-Za-z0-9_-]+)$/.exec(event.text.trim())?.[1];
  const digest = (s: string) => createHash("sha256").update(s).digest();
  if (!supplied || !state.pairToken || !timingSafeEqual(digest(supplied), digest(state.pairToken)))
    return;
  assertBotAvailable(row.userId, row.agentId, row.platform, row.botId!);
  const current = db
    .select()
    .from(imIntegrations)
    .where(
      and(
        eq(imIntegrations.agentId, row.agentId),
        eq(imIntegrations.userId, row.userId),
        eq(imIntegrations.platform, row.platform),
      ),
    )
    .get();
  const sameBot = current?.botId === row.botId,
    integrationId = sameBot ? current!.id : id("im");
  const offset = Math.max(
    sameBot ? current!.offset : 0,
    row.offset,
    row.platform === "telegram" && Number.isSafeInteger(Number(event.eventId))
      ? Number(event.eventId) + 1
      : 0,
  );
  const encrypted = encryptIm(state.credential);
  db.transaction((tx) => {
    if (current && !sameBot)
      tx.delete(imIntegrations).where(eq(imIntegrations.id, current.id)).run();
    if (sameBot)
      tx.update(imIntegrations)
        .set({
          enabled: true,
          status: "connecting",
          error: null,
          botName: row.botName!,
          offset,
          updatedAt: Math.max(now(), current!.updatedAt + 1),
        })
        .where(eq(imIntegrations.id, integrationId))
        .run();
    else
      tx.insert(imIntegrations)
        .values({
          id: integrationId,
          agentId: row.agentId,
          userId: row.userId,
          platform: row.platform,
          botId: row.botId!,
          botName: row.botName!,
          status: "connecting",
          offset,
          updatedAt: now(),
        })
        .run();
    tx.insert(imCredentials)
      .values({ integrationId, value: encrypted })
      .onConflictDoUpdate({ target: imCredentials.integrationId, set: { value: encrypted } })
      .run();
    tx.insert(imBindings)
      .values({ integrationId, senderId: event.senderId, chatId: event.chatId })
      .onConflictDoUpdate({
        target: imBindings.integrationId,
        set: { senderId: event.senderId, chatId: event.chatId },
      })
      .run();
    tx.update(imSetups)
      .set({ status: "completed", state: "{}" })
      .where(eq(imSetups.id, row.id))
      .run();
  });
  enqueueImMessage(
    integrationId,
    "Connected to Carmel Agent. Send a message to start, or /help for commands.",
    `pair:${row.id}`,
    false,
  );
  return integrationId;
}

export function resolveNotificationIntegration(
  userId: string,
  agentId: string,
  platform?: ImPlatform,
) {
  assertImAccess(userId, agentId);
  const candidates = db
    .select({ integration: imIntegrations })
    .from(imIntegrations)
    .innerJoin(imBindings, eq(imBindings.integrationId, imIntegrations.id))
    .where(
      and(
        eq(imIntegrations.userId, userId),
        eq(imIntegrations.agentId, agentId),
        eq(imIntegrations.enabled, true),
        eq(imIntegrations.proactive, true),
        platform ? eq(imIntegrations.platform, platform) : undefined,
      ),
    )
    .all()
    .map((r) => r.integration);
  const selected =
    platform || candidates.length === 1
      ? candidates[0]
      : candidates.find((r) => r.notificationDefault);
  if (!selected)
    throw new HttpError(
      candidates.length
        ? "Choose a messaging platform or set a notification default in Integrations."
        : "No enabled, paired integration allows proactive messages for this agent and user.",
    );
  return selected;
}

export function enqueueImMessage(
  integrationId: string,
  text: string,
  dedupKey: string,
  proactive: boolean,
  sessionId?: string,
  homeEventId?: string,
): ImDelivery {
  if (!text.trim() || text.length > 100_000)
    throw new HttpError("A message must contain between 1 and 100,000 characters.");
  const row = db.select().from(imIntegrations).where(eq(imIntegrations.id, integrationId)).get();
  if (!row) throw new HttpError("Integration not found.", 404);
  assertImAccess(row.userId, row.agentId);
  if (!row.enabled || (proactive && !row.proactive))
    throw new HttpError("Messaging is disabled for this integration.");
  const storedKey = dedupKey.startsWith("tool:") ? dedupKey : `${integrationId}:${dedupKey}`;
  db.insert(imOutbox)
    .values({
      id: id("im_delivery"),
      integrationId,
      dedupKey: storedKey,
      homeEventId,
      text,
      proactive,
      sessionId,
      status: "pending",
      createdAt: now(),
      nextAttemptAt: now(),
    })
    .onConflictDoNothing()
    .run();
  const delivery = db.select().from(imOutbox).where(eq(imOutbox.dedupKey, storedKey)).get()!;
  const actual =
    delivery.integrationId === row.id
      ? row
      : db
          .select()
          .from(imIntegrations)
          .where(eq(imIntegrations.id, delivery.integrationId))
          .get()!;
  return {
    id: delivery.id,
    platform: actual.platform,
    status: delivery.status,
    error: delivery.error ?? undefined,
    createdAt: delivery.createdAt,
  };
}

export function failImAccess(row: IntegrationRecord) {
  db.transaction((tx) => {
    tx.update(imIntegrations)
      .set({
        enabled: false,
        status: "error",
        error: "The agent is no longer available to this user.",
      })
      .where(eq(imIntegrations.id, row.id))
      .run();
    cancelIntegrationQueues(tx, row.id, "Access revoked.");
  });
}
