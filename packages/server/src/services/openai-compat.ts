import * as Pi from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const loose = <T extends z.ZodRawShape>(shape: T) => z.object(shape).passthrough();
const textPart = loose({ type: z.literal("text"), text: z.string() });
const imagePart = loose({
  type: z.literal("image_url"),
  image_url: z.union([z.string(), loose({ url: z.string() })]),
});
const refusalPart = loose({ type: z.literal("refusal"), refusal: z.string() });
const textContent = z.union([z.string(), z.array(textPart)]).nullish();
const posInt = z.number().int().positive().nullish();
const toolCallSchema = loose({
  id: z.string(),
  type: z.literal("function").optional(),
  function: loose({ name: z.string(), arguments: z.string().optional() }),
});
const messageSchema = z.discriminatedUnion("role", [
  loose({ role: z.literal("system"), content: textContent }),
  loose({ role: z.literal("developer"), content: textContent }),
  loose({
    role: z.literal("user"),
    content: z.union([z.string(), z.array(z.union([textPart, imagePart]))]),
  }),
  loose({
    role: z.literal("assistant"),
    content: z.union([z.string(), z.array(z.union([textPart, refusalPart]))]).nullish(),
    tool_calls: z.array(toolCallSchema).nullish(),
  }),
  loose({ role: z.literal("tool"), tool_call_id: z.string(), content: textContent }),
]);
const toolSchema = loose({
  type: z.literal("function"),
  function: loose({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().nullish(),
  }),
});

export const chatCompletionRequestSchema = loose({
  model: z.string().min(1),
  messages: z.array(messageSchema).min(1),
  stream: z.boolean().nullish(),
  stream_options: loose({ include_usage: z.boolean().optional() }).nullish(),
  tools: z.array(toolSchema).nullish(),
  tool_choice: z
    .union([z.enum(["auto", "none", "required"]), loose({ type: z.literal("function") })])
    .nullish(),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  max_tokens: posInt,
  max_completion_tokens: posInt,
  reasoning_effort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).nullish(),
  n: z.number().int().nullish(),
  response_format: loose({ type: z.string() }).nullish(),
  user: z.string().nullish(),
});
export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;

export class OpenAICompatError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 = 400,
    readonly code = "invalid_request_error",
  ) {
    super(message);
  }
}

const EMPTY_USAGE: Pi.Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const finishReason = (stop: Pi.StopReason) =>
  stop === "toolUse" ? "tool_calls" : stop === "length" ? "length" : "stop";
const joinText = (
  content: string | Array<{ text: string } | { refusal: string }> | null | undefined,
) =>
  !content
    ? ""
    : typeof content === "string"
      ? content
      : content.map((p) => ("text" in p ? p.text : p.refusal)).join("");

function toUserContent(
  content: string | Array<z.infer<typeof textPart> | z.infer<typeof imagePart>>,
): string | (Pi.TextContent | Pi.ImageContent)[] {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url.url;
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    if (!m) throw new OpenAICompatError("Only base64 data: URLs are supported for image_url.");
    return { type: "image", mimeType: m[1]!, data: m[2]! };
  });
}

function parseToolArguments(raw: string | undefined): Pi.ToolCall["arguments"] {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Pi.ToolCall["arguments"])
      : {};
  } catch {
    throw new OpenAICompatError("tool_calls[].function.arguments must be a JSON object.");
  }
}

export function toPiContext(request: ChatCompletionRequest): Pi.Context {
  if ((request.n ?? 1) !== 1) throw new OpenAICompatError("Only n=1 is supported.");
  if (request.response_format && request.response_format.type !== "text")
    throw new OpenAICompatError(
      `response_format "${request.response_format.type}" is not supported.`,
    );
  const systemParts: string[] = [];
  const messages: Pi.Message[] = [];
  const toolNames = new Map<string, string>();
  const timestamp = Date.now();
  for (const msg of request.messages) {
    if (msg.role === "system" || msg.role === "developer") {
      const text = joinText(msg.content);
      if (text) systemParts.push(text);
    } else if (msg.role === "user") {
      messages.push({ role: "user", content: toUserContent(msg.content), timestamp });
    } else if (msg.role === "assistant") {
      const text = joinText(msg.content);
      const content: Pi.AssistantMessage["content"] = [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...(msg.tool_calls ?? []).map((call) => {
          toolNames.set(call.id, call.function.name);
          return {
            type: "toolCall" as const,
            id: call.id,
            name: call.function.name,
            arguments: parseToolArguments(call.function.arguments),
          };
        }),
      ];
      messages.push({
        role: "assistant",
        content,
        api: "openai-completions",
        provider: "openai-compat-client",
        model: "client-history",
        usage: EMPTY_USAGE,
        stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
        timestamp,
      });
    } else {
      messages.push({
        role: "toolResult",
        toolCallId: msg.tool_call_id,
        toolName: toolNames.get(msg.tool_call_id) ?? "",
        content: [{ type: "text", text: joinText(msg.content) }],
        isError: false,
        timestamp,
      });
    }
  }
  const tools = request.tools?.map(({ function: fn }) => ({
    name: fn.name,
    description: fn.description ?? "",
    parameters: (fn.parameters ?? { type: "object", properties: {} }) as Pi.Tool["parameters"],
  }));
  return {
    ...(systemParts.length ? { systemPrompt: systemParts.join("\n\n") } : {}),
    messages,
    ...(tools?.length ? { tools } : {}),
  };
}

export function toPiStreamOptions(
  request: ChatCompletionRequest,
  model: Pi.Model<Pi.Api>,
): Pi.SimpleStreamOptions {
  const options: Pi.SimpleStreamOptions = {};
  if (request.temperature != null) options.temperature = request.temperature;
  const maxTokens = request.max_completion_tokens ?? request.max_tokens;
  if (maxTokens != null) options.maxTokens = maxTokens;
  if (request.top_p != null) options.samplingParams = { top_p: request.top_p };
  if (request.tool_choice === "none") options.toolChoice = "none";
  else if (request.tool_choice) options.toolChoice = "auto";
  if (request.reasoning_effort && request.reasoning_effort !== "none" && model.reasoning) {
    const level = Pi.clampThinkingLevel(model, request.reasoning_effort);
    if (level !== "off") options.reasoning = level as Pi.ThinkingLevel;
  }
  return options;
}

type ChunkEnvelope = { id: string; created: number; model: string };
const envelopeOf = (e: ChunkEnvelope, object: "chat.completion" | "chat.completion.chunk") => ({
  id: e.id,
  object,
  created: e.created,
  model: e.model,
});

export function createChunkTranslator(envelope: ChunkEnvelope, includeUsage: boolean) {
  const toolIndex = new Map<number, number>();
  const argsSent = new Set<number>();
  let sentRole = false;
  const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({
    ...envelopeOf(envelope, "chat.completion.chunk"),
    choices: [{ index: 0, delta, logprobs: null, finish_reason }],
  });
  const withRole = (delta: Record<string, unknown>) =>
    sentRole ? delta : ((sentRole = true), { role: "assistant", ...delta });
  const emitTool = (
    idx: number,
    block: Pi.AssistantMessage["content"][number] | undefined,
    args?: string,
    onlyIfUnsent = false,
  ) => {
    const out: object[] = [];
    if (block?.type === "toolCall" && block.name && !toolIndex.has(idx)) {
      const index = toolIndex.size;
      toolIndex.set(idx, index);
      out.push(
        chunk(
          withRole({
            tool_calls: [
              {
                index,
                id: block.id || `call_${randomUUID().replaceAll("-", "")}`,
                type: "function",
                function: { name: block.name, arguments: "" },
              },
            ],
          }),
        ),
      );
    }
    const index = toolIndex.get(idx);
    if (index !== undefined && args !== undefined && (!onlyIfUnsent || !argsSent.has(idx))) {
      argsSent.add(idx);
      out.push(chunk({ tool_calls: [{ index, function: { arguments: args } }] }));
    }
    return out;
  };
  return (event: Pi.AssistantMessageEvent): object[] => {
    switch (event.type) {
      case "start":
        return [chunk(withRole({ content: "" }))];
      case "text_delta":
        return event.delta ? [chunk(withRole({ content: event.delta }))] : [];
      case "thinking_delta":
        return event.delta ? [chunk(withRole({ reasoning_content: event.delta }))] : [];
      case "toolcall_start":
        return emitTool(event.contentIndex, event.partial.content[event.contentIndex]);
      case "toolcall_delta":
        return emitTool(
          event.contentIndex,
          event.partial.content[event.contentIndex],
          event.delta || undefined,
        );
      case "toolcall_end":
        return emitTool(
          event.contentIndex,
          event.toolCall,
          JSON.stringify(event.toolCall.arguments),
          true,
        );
      case "done":
        return [
          chunk({}, finishReason(event.message.stopReason)),
          ...(includeUsage
            ? [
                {
                  ...envelopeOf(envelope, "chat.completion.chunk"),
                  choices: [],
                  usage: toOpenAIUsage(event.message.usage),
                },
              ]
            : []),
        ];
      default:
        return [];
    }
  };
}

export function toChatCompletion(envelope: ChunkEnvelope, message: Pi.AssistantMessage) {
  let text = "";
  let reasoning = "";
  const toolCalls: object[] = [];
  for (const b of message.content) {
    if (b.type === "text") text += b.text;
    else if (b.type === "thinking" && !b.redacted) reasoning += b.thinking;
    else if (b.type === "toolCall")
      toolCalls.push({
        id: b.id,
        type: "function",
        function: { name: b.name, arguments: JSON.stringify(b.arguments) },
      });
  }
  return {
    ...envelopeOf(envelope, "chat.completion"),
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text || (toolCalls.length ? null : ""),
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          refusal: null,
        },
        logprobs: null,
        finish_reason: finishReason(message.stopReason),
      },
    ],
    usage: toOpenAIUsage(message.usage),
  };
}

export const toOpenAIError = (message: string, type = "api_error", code: string | null = null) => ({
  error: { message, type, param: null, code },
});

export function toOpenAIUsage(usage: Pi.Usage) {
  const prompt_tokens = usage.input + usage.cacheRead + usage.cacheWrite;
  return {
    prompt_tokens,
    completion_tokens: usage.output,
    total_tokens: prompt_tokens + usage.output,
    prompt_tokens_details: { cached_tokens: usage.cacheRead },
    completion_tokens_details: { reasoning_tokens: usage.reasoning ?? 0 },
  };
}
