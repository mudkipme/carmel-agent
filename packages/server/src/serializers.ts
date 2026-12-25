import * as Shared from "@carmel-agent/shared";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { eq } from "drizzle-orm";
import { agentHomes, agents, modelRefs, providerConfigs, users } from "./db/schema.ts";
import { resolveServerModelRef } from "./runtime/model.ts";
import { columnValues, findOne } from "./services/db-helpers.ts";
import { PENDING_ENTRY_ID_PREFIX } from "./services/pi-session-storage.ts";
import type { SessionWithMessages } from "./services/session-store.ts";

export const serializeUser = (u: typeof users.$inferSelect): Shared.User => ({
  id: u.id,
  username: u.username ?? undefined,
  name: u.name,
  email: u.email,
  role: u.role ?? "user",
  fastTaskModelRefId: u.fastTaskModelRefId ?? undefined,
  hasPassword: Boolean(u.passwordHash),
});

export const serializeAgentSettings = (a: typeof agents.$inferSelect): Shared.AgentConfig => ({
  ...a,
  color: a.color ?? undefined,
  conversationMode: Shared.agentConversationModeSchema.parse(a.conversationMode ?? "home"),
  defaultThinkingLevel: a.defaultThinkingLevel ?? "off",
});

export const serializePublicAgent = (a: typeof agents.$inferSelect): Shared.AgentConfig => ({
  ...serializeAgentSettings(a),
  systemPrompt: "",
  promptTemplates: [],
  mcpServers: [],
});

export function serializeModelRef(m: typeof modelRefs.$inferSelect): Shared.ModelRef {
  const base: Shared.ModelRef = {
    id: m.id,
    ownerUserId: m.ownerUserId,
    shared: m.shared,
    label: m.label,
    provider: m.provider,
    modelId: m.modelId,
    reasoning: m.reasoning,
    input: m.input,
    providerConfigId: m.providerConfigId ?? undefined,
    api: m.api ?? undefined,
    baseUrl: m.baseUrl ?? undefined,
    contextWindow: m.contextWindow ?? undefined,
    maxTokens: m.maxTokens ?? undefined,
    thinkingLevelMap: m.thinkingLevelMap ?? undefined,
  };
  const def = resolveServerModelRef(base);
  return {
    ...base,
    api: base.api ?? def.api,
    contextWindow: base.contextWindow ?? def.contextWindow,
    maxTokens: base.maxTokens ?? def.maxTokens,
    reasoning: def.reasoning,
    input: base.input ?? def.input,
    thinkingLevelMap: def.thinkingLevelMap,
  };
}

export const serializeProviderConfig = (
  c: typeof providerConfigs.$inferSelect,
): Shared.ProviderConfig => ({
  id: c.id,
  userId: c.userId,
  label: c.label,
  provider: c.provider,
  authType: c.authType ?? "api_key",
  apiKey: undefined,
  hasApiKey: Boolean(c.apiKey),
  hasOAuth: Boolean(c.oauthCredential),
  baseUrl: c.baseUrl ?? undefined,
  api: c.api ?? undefined,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

export const serializeSession = (
  session: Shared.Session | SessionWithMessages,
): Shared.Session => ({
  ...serializeSessionMetadata(session),
  messages: session.messages.map((m, i) =>
    serializeMessageForDisplay(m, session.id, session.messageEntryIds[i]),
  ),
  messageEntryIds: session.messageEntryIds,
  ...("olderCursor" in session ? { olderCursor: session.olderCursor } : {}),
});

export function sessionMetadataSerializer(userId: string) {
  const homeIds = new Set(
    columnValues(agentHomes, agentHomes.sessionId, eq(agentHomes.userId, userId)),
  );
  return (session: Shared.SessionMetadataSource) => serializeSessionMetadata(session, homeIds);
}

export function serializeSessionMetadata(
  session: Shared.SessionMetadataSource,
  homeSessionIds?: ReadonlySet<string>,
): Shared.SessionMetadata {
  const isHome = homeSessionIds
    ? homeSessionIds.has(session.id)
    : Boolean(findOne(agentHomes, eq(agentHomes.sessionId, session.id)));
  return { ...Shared.toSessionMetadata(session), ...(isHome ? { home: true } : {}) };
}

const truncateText = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, max)}\n\n[Truncated ${text.length - max} characters for display]`;

function serializeParts(
  content: unknown[],
  sessionId: string,
  entryId: string | undefined,
  role: "user" | "assistant" | "toolResult",
) {
  let imgIdx = 0;
  const validEntry = entryId && !entryId.startsWith(PENDING_ENTRY_ID_PREFIX);
  return content.flatMap((part, idx) => {
    if (!Shared.isRecord(part) || typeof part.type !== "string") return [];
    if (part.type === "image") {
      const kind = role === "toolResult" ? "tool-result-images" : "images";
      const key = role === "toolResult" ? idx : imgIdx++;
      return [
        {
          type: "image",
          mimeType: String(part.mimeType ?? "image/png"),
          url: validEntry
            ? `/api/sessions/${encodeURIComponent(sessionId)}/${kind}/${encodeURIComponent(entryId)}/${key}`
            : undefined,
        },
      ];
    }
    if (part.type === "text")
      return [
        {
          ...part,
          text:
            role === "toolResult"
              ? truncateText(String(part.text ?? ""), 8_000)
              : String(part.text ?? ""),
        },
      ];
    if (role === "assistant" && part.type === "thinking")
      return [
        {
          type: "thinking",
          thinking: String(part.thinking ?? ""),
          redacted: part.redacted === true ? true : undefined,
        },
      ];
    if (role === "assistant" && part.type === "toolCall")
      return [
        {
          type: "toolCall",
          id: typeof part.id === "string" ? part.id : "",
          name: typeof part.name === "string" ? part.name : "tool",
          arguments: summarizeValue(part.arguments),
        },
      ];
    return [part];
  });
}

function serializeMessageForDisplay(
  message: AgentMessage,
  sessionId: string,
  entryId: string | undefined,
): AgentMessage {
  if (!Shared.isRecord(message) || typeof message.role !== "string") return message;
  const role = (message as { role?: string }).role;
  if (role !== "user" && role !== "assistant" && role !== "toolResult") return message;
  const raw = (message as Record<string, unknown>).content;
  const content = Array.isArray(raw) ? serializeParts(raw, sessionId, entryId, role) : raw;
  return {
    ...message,
    content,
    ...(role === "assistant" ? { responseId: undefined, diagnostics: undefined } : {}),
    ...(role === "toolResult"
      ? { details: summarizeValue((message as Record<string, unknown>).details) }
      : {}),
  } as unknown as AgentMessage;
}

function summarizeValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return truncateText(value, 1_000);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 3) return "[Object omitted]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => summarizeValue(item, depth + 1));
    if (value.length > 20) items.push(`... ${value.length - 20} more items`);
    return items;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const result = Object.fromEntries(
    entries.slice(0, 30).map(([k, v]) => [k, summarizeValue(v, depth + 1)]),
  );
  if (entries.length > 30) result.__truncatedKeys = entries.length - 30;
  return result;
}
