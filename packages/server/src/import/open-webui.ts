import { isRecord, type ModelRef, type Session } from "@carmel-agent/shared";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  ImageContent,
  TextContent,
  Usage,
} from "@earendil-works/pi-ai";
import { id } from "../db/seed.ts";

type Options = Pick<Session, "userId" | "agentId" | "modelRefId" | "thinkingLevel"> & {
  modelRef: Pick<ModelRef, "provider" | "modelId" | "api">;
  now: number;
};

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : 0;
  return Number.isFinite(n) ? n : 0;
};
const ts = (v: unknown) => {
  const n = num(v);
  return n ? Math.round(n < 10_000_000_000 ? n * 1000 : n) : undefined;
};
const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
};

export function importOpenWebuiSessions(
  source: unknown,
  options: Options,
): { sessions: Session[]; skipped: number } {
  const chats = Array.isArray(source)
    ? source.filter(isRecord)
    : !isRecord(source)
      ? []
      : Array.isArray(source.chats ?? source.data ?? source.items)
        ? ((source.chats ?? source.data ?? source.items) as unknown[]).filter(isRecord)
        : isRecord(source.chat) || Array.isArray(source.messages) || isRecord(source.history)
          ? [source]
          : [];
  const sessions = chats.flatMap((chat) => {
    const converted = convertMessages(extractMessages(chat), options);
    if (!converted.length) return [];
    const inner = isRecord(chat.chat) ? chat.chat : undefined;
    const timestamps = converted
      .map((m) => m.timestamp)
      .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
    const createdAt = ts(chat.created_at ?? inner?.created_at) ?? timestamps[0] ?? options.now;
    const updatedAt = ts(chat.updated_at ?? inner?.updated_at) ?? timestamps.at(-1) ?? createdAt;
    const rawTitle = (str(chat.title) ?? str(inner?.title))?.trim();
    return [
      {
        id: id("session"),
        title: rawTitle ? rawTitle.slice(0, 160) : "Imported Open WebUI chat",
        userId: options.userId,
        agentId: options.agentId,
        modelRefId: options.modelRefId,
        thinkingLevel: options.thinkingLevel,
        revision: 0,
        messages: converted,
        messageEntryIds: [],
        createdAt,
        updatedAt,
      } satisfies Session,
    ];
  });
  return { sessions, skipped: chats.length - sessions.length };
}

function extractMessages(chatExport: Record<string, unknown>): Record<string, unknown>[] {
  const chat = isRecord(chatExport.chat) ? chatExport.chat : chatExport;
  const history = isRecord(chat.history) ? chat.history : undefined;
  const byId = isRecord(history?.messages) ? history.messages : undefined;
  let nextId = str(history?.currentId);
  if (byId && nextId) {
    const branch: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    while (nextId && !seen.has(nextId)) {
      seen.add(nextId);
      const msg = byId[nextId];
      if (!isRecord(msg)) break;
      branch.push(msg);
      nextId = str(msg.parentId);
    }
    if (branch.length) return branch.reverse();
  }
  const raw = Array.isArray(chat.messages)
    ? chat.messages
    : Array.isArray(chatExport.messages)
      ? chatExport.messages
      : [];
  return raw.filter(isRecord);
}

function convertMessages(messages: Record<string, unknown>[], options: Options): AgentMessage[] {
  const out: AgentMessage[] = [];
  messages.forEach((msg, index) => {
    const role = str(msg.role);
    const timestamp = ts(msg.timestamp) ?? options.now + index;
    if (role === "user") {
      const text = contentToText(msg.content);
      const images: ImageContent[] = Array.isArray(msg.files)
        ? msg.files.flatMap((f) => {
            if (!isRecord(f) || f.type !== "image") return [];
            const url = str(f.url) ?? str(f.data);
            const m = url ? /^data:([^;,]*);base64,(.*)$/s.exec(url.trim()) : null;
            return m?.[2] ? [{ type: "image", data: m[2], mimeType: m[1] || "image/png" }] : [];
          })
        : [];
      if (!text.trim() && !images.length) return;
      out.push({
        role: "user",
        content: images.length
          ? [...(text.trim() ? [{ type: "text", text } satisfies TextContent] : []), ...images]
          : text,
        timestamp,
      });
    } else if (role === "assistant") {
      const structured = outputToAssistantContent(msg.output);
      const { text, thinking } =
        structured.text || structured.thinking
          ? structured
          : splitReasoningDetails(contentToText(msg.content));
      if (!text.trim() && !thinking?.trim()) return;
      out.push({
        role: "assistant",
        content: [
          ...(thinking?.trim() ? [{ type: "thinking" as const, thinking }] : []),
          ...(text.trim() ? [{ type: "text" as const, text }] : []),
        ],
        api: (options.modelRef.api ?? "openai-completions") as Api,
        provider: options.modelRef.provider,
        model: str(msg.modelName) ?? str(msg.model) ?? options.modelRef.modelId,
        usage: convertUsage(msg.usage),
        stopReason: "stop",
        timestamp,
      } satisfies AssistantMessage);
    }
  });
  return out;
}

const contentToText = (c: unknown): string =>
  typeof c === "string"
    ? c
    : Array.isArray(c)
      ? c
          .map((p) =>
            typeof p === "string"
              ? p
              : isRecord(p)
                ? (str(p.text) ?? str(p.content) ?? str(p.value) ?? "")
                : "",
          )
          .filter(Boolean)
          .join("\n")
      : isRecord(c)
        ? (str(c.text) ?? str(c.content) ?? "")
        : "";

function outputToAssistantContent(output: unknown) {
  if (!Array.isArray(output)) return { text: "" };
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  for (const item of output) {
    if (!isRecord(item) || !Array.isArray(item.content)) continue;
    const target = item.type === "reasoning" ? thinkingParts : textParts;
    for (const p of item.content)
      if (isRecord(p) && p.type === "output_text" && typeof p.text === "string")
        target.push(p.text);
  }
  return {
    text: textParts.join("\n\n").trim(),
    thinking: thinkingParts.join("\n\n").trim() || undefined,
  };
}

function splitReasoningDetails(content: string) {
  const thinkingParts: string[] = [];
  const text = content
    .replace(/<details\b(?=[^>]*\btype=["']reasoning["'])[^>]*>[\s\S]*?<\/details>/gi, (d) => {
      const cleaned = d
        .replace(/^<details\b[^>]*>|<\/details>$|<summary\b[^>]*>[\s\S]*?<\/summary>|<[^>]+>/gi, "")
        .trim()
        .replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|#39);/gi, (entity, v: string) => {
          const k = v.toLowerCase();
          return (
            HTML_ENTITIES[k] ??
            (k.startsWith("#x")
              ? String.fromCodePoint(Number.parseInt(k.slice(2), 16))
              : k.startsWith("#")
                ? String.fromCodePoint(Number.parseInt(k.slice(1), 10))
                : entity)
          );
        })
        .replace(/^>\s?/gm, "")
        .trim();
      if (cleaned) thinkingParts.push(cleaned);
      return "";
    })
    .trim();
  return { text, thinking: thinkingParts.join("\n\n").trim() || undefined };
}

function convertUsage(usage: unknown): Usage {
  const u = isRecord(usage) ? usage : {};
  const input = num(u.prompt_tokens);
  const output = num(u.completion_tokens);
  const details = isRecord(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const cost = isRecord(u.cost_details) ? u.cost_details : {};
  const inputCost = num(cost.upstream_inference_prompt_cost);
  const outputCost = num(cost.upstream_inference_completions_cost);
  return {
    input,
    output,
    cacheRead: num(details.cached_tokens),
    cacheWrite: num(details.cache_write_tokens),
    totalTokens: num(u.total_tokens) || input + output,
    cost: {
      input: inputCost,
      output: outputCost,
      cacheRead: 0,
      cacheWrite: 0,
      total: num(u.cost) || inputCost + outputCost,
    },
  };
}
