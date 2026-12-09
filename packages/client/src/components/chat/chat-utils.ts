import { i18n } from "@lingui/core";
import type {
  AgentMessage,
  AssistantMessage,
  ImageContent,
  TextContent,
  ToolResultMessage,
  Usage,
} from "@carmel-agent/shared/pi";
import { type ChatAttachment, isUserMessage } from "@carmel-agent/shared";

type DisplayImageContent = ImageContent & { data?: string; url?: string };

export type EditableUserImage = {
  key: string;
  src?: string;
  label: string;
  removal: { kind: "content"; index: number };
};

export const imageSrc = (image: { url?: string; data?: string; mimeType?: string }) =>
  image.url ||
  (image.data ? `data:${image.mimeType ?? "image/png"};base64,${image.data}` : undefined);

const isPart =
  <T extends { type: string }>(type: T["type"]) =>
  (c: unknown): c is T =>
    typeof c === "object" && c !== null && (c as T).type === type;
const isTextContent = isPart<TextContent>("text");
const isImageContent = isPart<DisplayImageContent>("image");

export function getMessageText(message: AgentMessage | AssistantMessage) {
  if (message.role === "assistant")
    return message.content
      .filter(isTextContent)
      .map((p) => p.text)
      .join("\n\n")
      .trim();
  if (!isUserMessage(message as AgentMessage)) return "";
  const content = (message as AgentMessage & { content?: unknown }).content;
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? content
        .filter(isTextContent)
        .map((p) => p.text)
        .join("\n\n")
        .trim()
    : "";
}

export function getMessageImages(message: AgentMessage): DisplayImageContent[] {
  const content = (message as AgentMessage & { content?: unknown }).content;
  return Array.isArray(content) ? content.filter(isImageContent) : [];
}

export function getEditableUserImages(message: AgentMessage): EditableUserImage[] {
  if (!isUserMessage(message)) return [];
  return getMessageImages(message).map((image, index) => ({
    key: `content:${index}`,
    src: imageSrc(image),
    label: i18n._("Image"),
    removal: { kind: "content", index },
  }));
}

export function findMessageIndex(messages: AgentMessage[], target: AgentMessage) {
  const ref = messages.indexOf(target);
  if (ref >= 0) return ref;
  const targetJson = JSON.stringify("content" in target ? target.content : undefined);
  return messages.findIndex(
    (m) =>
      m.role === target.role &&
      m.timestamp === target.timestamp &&
      JSON.stringify("content" in m ? m.content : undefined) === targetJson,
  );
}

export function buildToolResultsById(messages: AgentMessage[]) {
  const results = new Map<string, ToolResultMessage>();
  for (const m of messages) if (m.role === "toolResult") results.set(m.toolCallId, m);
  return results;
}

const formatTokenCount = (n: number) =>
  n < 1000 ? `${n}` : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;

export function formatUsage(usage?: Usage) {
  if (!usage) return "";
  const parts: string[] = [];
  if (usage.input) parts.push(i18n._("in {value}", { value: formatTokenCount(usage.input) }));
  if (usage.output) parts.push(i18n._("out {value}", { value: formatTokenCount(usage.output) }));
  if (usage.cacheRead)
    parts.push(i18n._("read {value}", { value: formatTokenCount(usage.cacheRead) }));
  if (usage.cacheWrite)
    parts.push(i18n._("write {value}", { value: formatTokenCount(usage.cacheWrite) }));
  if (usage.cost?.total) parts.push(`$${usage.cost.total.toFixed(4)}`);
  return parts.join(" ");
}

const summarize = (text: string) =>
  text.length <= 2_000
    ? text
    : i18n._("{value}\n\n[Truncated {value2} characters for display]", {
        value: text.slice(0, 2_000),
        value2: text.length - 2_000,
      });

export function formatToolResult(result?: ToolResultMessage) {
  if (!result) return "(no result)";
  const text = result.content
    ?.map((p) =>
      p.type === "text"
        ? p.text
        : p.type === "image"
          ? i18n._("[Image output: {mimeType}]", { mimeType: p.mimeType })
          : "",
    )
    .filter(Boolean)
    .join("\n");
  return summarize(text || "(no output)");
}

export function formatJson(value: unknown) {
  if (typeof value === "undefined") return "{}";
  try {
    return summarize(JSON.stringify(value, null, 2));
  } catch {
    return summarize(String(value));
  }
}

export async function fileToImageAttachment(file: File): Promise<ChatAttachment> {
  if (!file.type.startsWith("image/"))
    throw new Error(i18n._("{name} is not an image.", { name: file.name }));
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error(i18n._("Failed to read file.")));
    reader.readAsDataURL(file);
  });
  const content = dataUrl.split(",", 2)[1] ?? "";
  return {
    id: `${file.name}_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    type: "image",
    fileName: file.name,
    mimeType: file.type || "image/png",
    size: file.size,
    content,
    preview: content,
  };
}

export function attachmentToImageContent(attachment: ChatAttachment): ImageContent {
  if (!attachment.content)
    throw new Error(i18n._("{fileName} has no image content.", { fileName: attachment.fileName }));
  return { type: "image", data: attachment.content, mimeType: attachment.mimeType };
}

export function parseSkillInvocation(text: string) {
  const m = text.match(
    /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/,
  );
  return m ? { name: m[1], location: m[2], body: m[3], prompt: m[4] } : undefined;
}

export function collaborationOriginIndex(
  messages: readonly AgentMessage[],
  collaborationId: string,
): number {
  const calls = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (
          part.type === "toolCall" &&
          (part.name === "ask_agent" ||
            part.name === "delegate_task" ||
            (part.name === "codemode" &&
              /\b(ask_agent|delegate_task)\b/.test(JSON.stringify(part.arguments))))
        ) {
          calls.set(part.id, index);
        }
      }
    } else if (
      message.role === "toolResult" &&
      calls.has(message.toolCallId) &&
      JSON.stringify(message.content).includes(collaborationId)
    ) {
      return calls.get(message.toolCallId)!;
    }
  }
  return -1;
}
