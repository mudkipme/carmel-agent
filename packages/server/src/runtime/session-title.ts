import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Api,
  type Model,
  type Models,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

export async function generateSessionTitle({
  model,
  modelRuntime,
  timeoutMs = 60_000,
  messages,
}: {
  model: Model<Api>;
  modelRuntime: Pick<Models, "completeSimple">;
  timeoutMs?: number;
  messages: AgentMessage[];
}) {
  const transcript = messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(0, 4)
    .map((m) => {
      const text = extractText(m);
      return text ? `${m.role === "user" ? "User" : "Assistant"}: ${text}` : "";
    })
    .filter(Boolean)
    .join("\n")
    .slice(0, 4000);
  if (!transcript) return undefined;

  const level = getSupportedThinkingLevels(model).includes("off")
    ? "off"
    : (clampThinkingLevel(model, "low") as ThinkingLevel);
  const response = await modelRuntime.completeSimple(
    model,
    {
      systemPrompt:
        "Generate a concise chat title. Return only the title, with no quotes, no markdown, and no punctuation suffix.",
      messages: [
        {
          role: "user",
          content: `Create a title of 3 to 7 words for this conversation:\n\n${transcript}`,
          timestamp: Date.now(),
        },
      ],
    },
    {
      timeoutMs,
      signal: AbortSignal.timeout(timeoutMs),
      maxTokens: level === "off" ? 64 : 1024,
      reasoning: level === "off" ? undefined : level,
    },
  );
  if (response.stopReason === "error")
    throw new Error(response.errorMessage || "Session title generation failed.");
  const cleaned = extractText(response)
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.。!！?？:：;；]+$/g, "");
  return cleaned ? (cleaned.length > 64 ? cleaned.slice(0, 64).trim() : cleaned) : undefined;
}

export function shouldGenerateSessionTitle(title: string, messages: AgentMessage[]) {
  return (
    isPlaceholderTitle(title) &&
    messages.some((m) => m.role === "user") &&
    messages.some((m) => m.role === "assistant" && !m.errorMessage)
  );
}

export function isPlaceholderTitle(title: string) {
  const n = title.trim().toLowerCase();
  return n === "untitled session" || n === "new chat" || n.startsWith("session_");
}

function extractText(message: AgentMessage) {
  if (!("content" in message)) return "";
  if (typeof message.content === "string") return message.content.trim();
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text.trim())
    .filter(Boolean)
    .join(" ")
    .trim();
}
