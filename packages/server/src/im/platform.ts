import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { Domain, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import type { ImPlatform, PromptInput } from "@carmel-agent/shared";

export type ImCredential = { token?: string; appId?: string; appSecret?: string };
export type ImIncoming = {
  eventId: string;
  senderId: string;
  chatId: string;
  text: string;
  imageKeys: string[];
  messageId?: string;
};
export type BotIdentity = { id: string; name: string };
export type ImTransport = {
  start(): Promise<void>;
  stop(): void;
  send(chatId: string, text: string, dedupKey: string, editId?: string): Promise<string>;
  image(key: string, messageId?: string): Promise<NonNullable<PromptInput["images"]>[number]>;
};
export class ImProviderError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    readonly uncertain = false,
  ) {
    super(message);
  }
}

const maxImageBytes = 10 * 1024 * 1024;
export const apiBase = (platform: ImPlatform) =>
  platform === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";

export async function safeFetch(
  url: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "PATCH";
    headers?: Record<string, string>;
    body?: BodyInit;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBytes?: number;
    check?: (response: Response) => void;
    onNetworkError?: () => Error;
  } = {},
): Promise<{ response: Response; bytes: Buffer }> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? (options.signal ? 40_000 : 15_000));
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? "GET",
      redirect: "error",
      headers: options.headers,
      body: options.body,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
  } catch (error) {
    throw options.onNetworkError ? options.onNetworkError() : error;
  }
  try {
    options.check?.(response);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty response.");
    const limit = options.maxBytes ?? 1024 * 1024;
    const parts: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.length;
        if (length > limit) throw new Error("Messaging response exceeds the size limit.");
        parts.push(part.value);
      }
      return { response, bytes: Buffer.concat(parts) };
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
}

async function requestJson(
  url: string,
  body?: unknown,
  signal?: AbortSignal,
  mutation = false,
  headers?: Record<string, string>,
  method: "GET" | "POST" | "PUT" | "PATCH" = "POST",
) {
  try {
    const { bytes } = await safeFetch(url, {
      method,
      headers: body !== undefined ? { "content-type": "application/json", ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
      onNetworkError: () =>
        new ImProviderError(
          "Cannot reach the messaging service.",
          mutation ? undefined : 5000,
          mutation,
        ),
      check(res) {
        if (res.status === 429)
          throw new ImProviderError(
            "Messaging service rate limit reached.",
            Math.max(1000, Number(res.headers.get("retry-after") ?? 5) * 1000),
          );
        if (!res.ok)
          throw new ImProviderError(
            `Messaging service returned HTTP ${res.status}.`,
            res.status >= 500 && !mutation ? 5000 : undefined,
            mutation && res.status >= 500,
          );
      },
    });
    return JSON.parse(bytes.toString("utf8")) as Record<string, any>;
  } catch (error) {
    if (error instanceof ImProviderError) throw error;
    throw new ImProviderError(
      "Messaging service returned an invalid response.",
      undefined,
      mutation,
    );
  }
}

async function fetchImage(url: string, errorMessage: string, headers?: Record<string, string>) {
  try {
    let mimeType = "";
    const { bytes } = await safeFetch(url, {
      headers,
      maxBytes: maxImageBytes,
      check(res) {
        mimeType = res.headers.get("content-type")?.split(";")[0] ?? "";
        if (!res.ok || !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mimeType))
          throw new Error();
      },
    });
    return { type: "image" as const, data: bytes.toString("base64"), mimeType };
  } catch {
    throw new Error(errorMessage);
  }
}

export function telegramIncoming(update: Record<string, any>): ImIncoming | undefined {
  const m = update.message;
  if (
    !Number.isSafeInteger(update.update_id) ||
    !m ||
    m.chat?.type !== "private" ||
    !m.from?.id ||
    m.from.is_bot ||
    !m.chat?.id
  )
    return;
  const image = Array.isArray(m.photo) ? m.photo.at(-1)?.file_id : undefined;
  return {
    eventId: String(update.update_id),
    senderId: String(m.from.id),
    chatId: String(m.chat.id),
    text:
      m.text ??
      m.caption ??
      (image ? "" : "[Unsupported attachment. Please send text or an image.]"),
    imageKeys: image ? [image] : [],
    messageId: String(m.message_id),
  };
}

export function larkIncoming(data: Record<string, any>): ImIncoming | undefined {
  const m = data.message;
  if (
    data.sender?.sender_type !== "user" ||
    m?.chat_type !== "p2p" ||
    !data.sender.sender_id?.open_id ||
    !m.message_id ||
    !m.chat_id
  )
    return;
  let content: Record<string, any>;
  try {
    content = JSON.parse(m.content);
  } catch {
    return;
  }
  if (!content || typeof content !== "object" || Array.isArray(content)) return;
  return {
    eventId: m.message_id,
    senderId: data.sender.sender_id.open_id,
    chatId: m.chat_id,
    text:
      m.message_type === "text"
        ? (content.text ?? "")
        : m.message_type === "image"
          ? ""
          : "[Unsupported attachment. Please send text or an image.]",
    imageKeys:
      m.message_type === "image" && typeof content.image_key === "string"
        ? [content.image_key]
        : [],
    messageId: m.message_id,
  };
}

function telegramApi(credential: ImCredential, signal?: AbortSignal) {
  return async (method: string, body: unknown, mutation = false) => {
    const result = await requestJson(
      `https://api.telegram.org/bot${credential.token}/${method}`,
      body,
      signal,
      mutation,
    );
    if (!result.ok) {
      if (
        method === "editMessageText" &&
        String(result.description).includes("message is not modified")
      )
        return { message_id: (body as { message_id: number }).message_id };
      throw new ImProviderError(
        `Telegram rejected ${method}${result.error_code === 409 ? ": another poller or webhook is using this bot" : ""}.`,
        result.error_code === 429 ? Number(result.parameters?.retry_after ?? 5) * 1000 : undefined,
      );
    }
    return result.result;
  };
}

function larkApi(platform: ImPlatform, credential: ImCredential) {
  let token = "",
    expiresAt = 0;
  const accessToken = async () => {
    if (Date.now() < expiresAt) return token;
    const res = await requestJson(
      `${apiBase(platform)}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        app_id: credential.appId,
        app_secret: credential.appSecret,
      },
    );
    if (res.code !== 0 || !res.tenant_access_token)
      throw new ImProviderError("Feishu/Lark app credentials are invalid or unavailable.");
    token = res.tenant_access_token;
    expiresAt = Date.now() + Math.max(30, Number(res.expire ?? 7200) - 120) * 1000;
    return token;
  };
  return {
    accessToken,
    async call(
      path: string,
      body?: unknown,
      method: "GET" | "POST" | "PUT" | "PATCH" = "POST",
      mutation = false,
    ) {
      const res = await requestJson(
        `${apiBase(platform)}${path}`,
        body,
        undefined,
        mutation,
        { authorization: `Bearer ${await accessToken()}` },
        method,
      );
      if (res.code !== 0) {
        if ([99991663, 99991668].includes(res.code)) {
          expiresAt = 0;
          throw new ImProviderError("Feishu/Lark access token expired.", 1000);
        }
        throw new ImProviderError(
          `Feishu/Lark rejected the request (code ${Number(res.code)}).`,
          res.code === 99991400 ? 5000 : undefined,
        );
      }
      return res;
    },
  };
}

export async function validateImCredential(
  platform: ImPlatform,
  credential: ImCredential,
): Promise<BotIdentity> {
  if (platform === "telegram") {
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(credential.token ?? ""))
      throw new Error("Invalid Telegram bot token format.");
    const api = telegramApi(credential);
    const me = await api("getMe", {});
    if ((await api("getWebhookInfo", {})).url)
      throw new Error(
        "This bot has a webhook configured. Remove it from its previous integration before connecting.",
      );
    return { id: String(me.id), name: me.username };
  }
  const result = await larkApi(platform, credential).call(
    "/open-apis/bot/v3/info",
    undefined,
    "GET",
  );
  if (!result.bot?.open_id) throw new Error("Enable the bot capability for this Feishu/Lark app.");
  return { id: credential.appId!, name: result.bot.bot_name ?? credential.appId! };
}

export function createImTransport(options: {
  platform: ImPlatform;
  credential: ImCredential;
  offset: number;
  receive: (event: ImIncoming) => Promise<void>;
  checkpoint: (offset: number) => void;
  health: (error?: string) => void;
}): ImTransport {
  const controller = new AbortController();
  if (options.platform === "telegram") {
    const api = telegramApi(options.credential, controller.signal);
    return {
      async start() {
        let offset = options.offset,
          failures = 0;
        while (!controller.signal.aborted) {
          try {
            const updates = await api("getUpdates", {
              offset,
              timeout: 25,
              allowed_updates: ["message"],
            });
            failures = 0;
            options.health();
            for (const update of updates) {
              if (controller.signal.aborted) break;
              const event = telegramIncoming(update);
              if (event) await options.receive(event);
              options.checkpoint((offset = update.update_id + 1));
            }
          } catch (error) {
            if (controller.signal.aborted) return;
            options.health(
              error instanceof ImProviderError
                ? error.message
                : "Cannot receive Telegram messages.",
            );
            await delay(Math.min(60_000, 2000 * 2 ** Math.min(failures++, 5)), undefined, {
              signal: controller.signal,
            }).catch(() => {});
          }
        }
      },
      stop: () => controller.abort(),
      async send(chatId, text, _key, editId) {
        const res = await api(
          editId ? "editMessageText" : "sendMessage",
          {
            chat_id: chatId,
            text,
            ...(editId ? { message_id: Number(editId) } : {}),
            link_preview_options: { is_disabled: true },
          },
          true,
        );
        return String(res.message_id);
      },
      async image(key) {
        const file = await api("getFile", { file_id: key });
        if (
          file.file_size > maxImageBytes ||
          typeof file.file_path !== "string" ||
          !/^[\w./-]+$/.test(file.file_path)
        )
          throw new Error("The image exceeds the 10 MB limit or has an invalid path.");
        return fetchImage(
          `https://api.telegram.org/file/bot${options.credential.token}/${file.file_path}`,
          "Cannot download the Telegram image (maximum 10 MB).",
        );
      },
    };
  }
  const api = larkApi(options.platform, options.credential);
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const dispatcher = new EventDispatcher({}).register({
    "im.message.receive_v1": async (data) => {
      const event = !controller.signal.aborted ? larkIncoming(data) : undefined;
      if (event) await options.receive(event);
    },
  });
  const connected = () => {
    clearTimeout(reconnectTimer);
    failures = 0;
    options.health();
  };
  const retry = () => {
    if (controller.signal.aborted) return;
    options.health(
      "Cannot connect to Feishu/Lark. Check app publishing, permissions, and long-connection event subscriptions.",
    );
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(
      () => {
        if (!controller.signal.aborted) void ws.start({ eventDispatcher: dispatcher }).catch(retry);
      },
      Math.min(60_000, 5000 * 2 ** Math.min(failures++, 4)),
    );
    reconnectTimer.unref();
  };
  const noop = () => {};
  const ws = new WSClient({
    appId: options.credential.appId!,
    appSecret: options.credential.appSecret!,
    domain: options.platform === "lark" ? Domain.Lark : Domain.Feishu,
    handshakeTimeoutMs: 15_000,
    logger: { error: noop, warn: noop, info: noop, debug: noop, trace: noop },
    onReady: connected,
    onReconnected: connected,
    onReconnecting: () => options.health("Reconnecting to Feishu/Lark."),
    onError: retry,
  });
  return {
    start: async () => {
      await ws.start({ eventDispatcher: dispatcher }).catch(retry);
    },
    stop() {
      controller.abort();
      clearTimeout(reconnectTimer);
      ws.close({ force: true });
    },
    async send(chatId, text, key, editId) {
      const uuid = createHash("sha256").update(key).digest("hex").slice(0, 32);
      const card = JSON.stringify({
        config: { wide_screen_mode: true },
        elements: [{ tag: "markdown", content: text }],
      });
      const plainText = JSON.stringify({ text });
      const post = (msg_type: "text" | "interactive", content: string) =>
        api.call(
          "/open-apis/im/v1/messages?receive_id_type=chat_id",
          { receive_id: chatId, msg_type, uuid, content },
          "POST",
          true,
        );
      try {
        if (editId) {
          const isPlain = editId.startsWith("text:");
          await api.call(
            `/open-apis/im/v1/messages/${encodeURIComponent(isPlain ? editId.slice(5) : editId)}`,
            isPlain ? { msg_type: "text", content: plainText } : { content: card },
            isPlain ? "PUT" : "PATCH",
            true,
          );
          return editId;
        }
        return (await post("interactive", card)).data.message_id;
      } catch (error) {
        if (
          !(error instanceof ImProviderError) ||
          error.uncertain ||
          error.retryAfterMs !== undefined
        )
          throw error;
        return `text:${(await post("text", plainText)).data.message_id}`;
      }
    },
    async image(key, messageId) {
      if (!messageId) throw new Error("Image message ID is missing.");
      return fetchImage(
        `${apiBase(options.platform)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=image`,
        "Cannot download the Feishu/Lark image (maximum 10 MB). Check message resource permissions.",
        { authorization: `Bearer ${await api.accessToken()}` },
      );
    },
  };
}

export function splitImText(text: string, size = 3500): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const point of text) {
    if (chunk.length + point.length > size) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += point;
  }
  if (chunk) chunks.push(chunk);
  return chunks.length ? chunks : ["(No text response.)"];
}
