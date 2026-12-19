import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ApiSchemas } from "./api.ts";
import type { AgentRunOutcome } from "./realtime.ts";
import type { MessageReference } from "./schemas.ts";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export const CARMEL_LINK_PLACEHOLDER = "{{CARMEL_URL}}";
export const resolveCarmelLinks = (text: string, baseUrl?: string) =>
  text.replaceAll(CARMEL_LINK_PLACEHOLDER, baseUrl?.replace(/\/+$/, "") ?? "");

export const GENERATIVE_UI_LANGUAGE = "ui";
const GENERATIVE_UI_BLOCK = new RegExp(
  `^[ \\t]*(\`{3,}|~{3,})${GENERATIVE_UI_LANGUAGE}[ \\t]*\\r?\\n[\\s\\S]*?(?:^[ \\t]*\\1[\`~]*[ \\t]*\\r?$|(?![\\s\\S]))`,
  "gm",
);
export const replaceGenerativeUi = (text: string, replacement: string) =>
  text.replace(GENERATIVE_UI_BLOCK, () => replacement).trim();

// Message inspection and editing
export const isUserMessage = (message: AgentMessage) =>
  (message as { role?: string }).role === "user";

export function isEditableAssistantMessage(
  message: AgentMessage,
): message is AgentMessage & AssistantMessage {
  const current = message as { role?: string; content?: unknown };
  if (current.role !== "assistant" || !Array.isArray(current.content)) return false;
  let hasText = false;
  for (const part of current.content) {
    if (!isRecord(part)) continue;
    if (part.type === "toolCall") return false;
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) hasText = true;
  }
  return hasText;
}

export type UserMessageEditOptions = { removedImageIndexes?: number[] };

export function updateUserMessageContent(
  message: AgentMessage,
  content: string,
  options?: UserMessageEditOptions,
): AgentMessage {
  if (!isUserMessage(message)) return message;
  const current = message as AgentMessage & { content?: unknown };
  if (typeof current.content === "string") return { ...message, content } as AgentMessage;
  if (!Array.isArray(current.content)) return message;
  const removed = new Set(options?.removedImageIndexes ?? []);
  let replacedText = false;
  let imageIndex = 0;
  const nextContent: unknown[] = [];
  for (const part of current.content) {
    if (isRecord(part) && part.type === "image") {
      if (!removed.has(imageIndex++)) nextContent.push(part);
    } else if (isRecord(part) && part.type === "text" && !replacedText) {
      replacedText = true;
      nextContent.push({ ...part, text: content });
    } else nextContent.push(part);
  }
  if (!replacedText) nextContent.unshift({ type: "text", text: content });
  return { ...message, content: nextContent } as AgentMessage;
}

export function updateAssistantMessageContent(
  message: AgentMessage,
  content: string,
): AgentMessage {
  const current = message as AgentMessage & { content?: unknown };
  if (!Array.isArray(current.content)) return message;
  let textSeen = false;
  const nextContent: unknown[] = [];
  for (const part of current.content) {
    if (isRecord(part) && part.type === "text") {
      if (textSeen) continue;
      textSeen = true;
      nextContent.push({ ...part, text: content });
    } else nextContent.push(part);
  }
  if (!textSeen) nextContent.push({ type: "text", text: content });
  return { ...message, content: nextContent } as AgentMessage;
}

export function parseSkillInvocation(text: string) {
  const m = text.match(
    /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/,
  );
  return m ? { name: m[1]!, location: m[2]!, body: m[3]!, prompt: m[4] } : undefined;
}

// Slash commands
export const SKILL_COMMAND_PREFIX = "skill:";
export type AgentSlashCommand = ApiSchemas["AgentSlashCommand"];
export type AgentSlashCommandSource = AgentSlashCommand["source"];
export type AgentCommandPayload = { commands: AgentSlashCommand[] };
export type ParsedSlashCommand = { name: string; skillName?: string; args: string };
export const skillCommandName = (skillName: string) => `${SKILL_COMMAND_PREFIX}${skillName}`;
export const slashCommandText = (commandName: string) => `/${commandName} `;
export function parseSlashCommand(text: string): ParsedSlashCommand | undefined {
  const m = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  if (!m) return undefined;
  const name = m[1]!;
  return {
    name,
    skillName: name.startsWith(SKILL_COMMAND_PREFIX)
      ? name.slice(SKILL_COMMAND_PREFIX.length)
      : undefined,
    args: m[2] ?? "",
  };
}

// Message references
export type ReferenceMessage = AgentMessage & {
  references?: MessageReference[];
  referenceContext?: string;
};
export const getMessageReferences = (message: AgentMessage): MessageReference[] =>
  (message as ReferenceMessage).references ?? [];
export const referenceKey = (ref: MessageReference) =>
  ref.kind === "agent"
    ? `agent:${ref.agentId}`
    : ref.kind === "session"
      ? `session:${ref.sessionId}`
      : `${ref.kind}:${ref.path}`;
export const referenceLabel = (ref: MessageReference) =>
  ref.kind === "session" || ref.kind === "agent" ? ref.label : ref.path;

// User request receipts
export type UserRequestReceipt = {
  requestId: string;
  kind: "question" | "secret";
  status: "answered" | "cancelled" | "expired" | "unavailable";
  name?: string;
  scope?: "session" | "agent";
  question?: string;
  answer?: string;
};
export type UserRequestReceiptMessage = Extract<AgentMessage, { role: "user" }> & {
  userRequestReceipt: UserRequestReceipt;
  userRequestContext: string;
};
export function getUserRequestReceipt(message: AgentMessage): UserRequestReceipt | undefined {
  if (message.role === "toolResult")
    return (message.details as { userRequestReceipt?: UserRequestReceipt } | undefined)
      ?.userRequestReceipt;
  return (message as Partial<UserRequestReceiptMessage>).userRequestReceipt;
}
export function userRequestReceiptText(r: UserRequestReceipt) {
  if (r.status !== "answered")
    return `${r.name ?? r.question ?? "Request"} · ${r.status === "cancelled" ? "Declined" : r.status === "expired" ? "Expired" : "Credential unavailable"}`;
  return r.kind === "secret"
    ? `${r.name} · Credential provided · ${r.scope === "agent" ? "Saved to environment" : "This session"}`
    : `${r.question}\n${r.answer}`;
}

// Home notices (issues & collaborations)
export type HomeIssueUpdate = {
  id: string;
  agentId: string;
  title: string;
  status: ApiSchemas["Issue"]["status"];
  lastRunOutcome?: AgentRunOutcome;
};
const ISSUE_NOTICE_STATUS: Record<string, ApiSchemas["Issue"]["status"]> = {
  "Ready for review": "in_review",
  needs_input: "needs_input",
  "Needs your input": "needs_input",
  "Needs input": "needs_input",
  blocked: "blocked",
  Blocked: "blocked",
  failed: "backlog",
  interrupted: "backlog",
  cancelled: "backlog",
};
export function homeIssueUpdate(message: { text: string; issue?: HomeIssueUpdate }) {
  if (message.issue) return message.issue;
  const m = message.text.match(
    /^\[([^\]\n]+)\]\(\/agents\/([^/\s)]+)\/(?:issues|tasks)\/([^/?\s)]+)(?:\?[^)]*)?\) — ([^\n]+)/,
  );
  const status = m ? ISSUE_NOTICE_STATUS[m[4]!] : undefined;
  if (!m || !status) return;
  return {
    id: m[3]!,
    agentId: m[2]!,
    title: m[1]!,
    status,
    ...(["failed", "interrupted", "cancelled"].includes(m[4]!)
      ? { lastRunOutcome: m[4] as AgentRunOutcome }
      : {}),
  } satisfies HomeIssueUpdate;
}

export type CollaborationReply = {
  id: string;
  agentId: string;
  agentName?: string;
  answer: string;
  taskId?: string;
  sessionId?: string;
};
export function collaborationReply(message: {
  text: string;
  collaboration?: CollaborationReply;
}): CollaborationReply | undefined {
  if (message.collaboration) return message.collaboration;
  const m = message.text.match(
    /^Agent (agent_[^\s]+) replied to collaboration (collaboration_[^\s:]+):\n([\s\S]*)$/,
  );
  if (!m) return;
  const task = m[3]!.match(
    /\nTask: \/agents\/[^/\s]+\/tasks\/([^\s.]+)\. Reported results still require human acceptance\.$/,
  );
  return {
    id: m[2]!,
    agentId: m[1]!,
    answer: task ? m[3]!.slice(0, task.index) : m[3]!,
    ...(task ? { taskId: task[1] } : {}),
  };
}
