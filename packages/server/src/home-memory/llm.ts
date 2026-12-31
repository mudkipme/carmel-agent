import { createHash } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type AssistantMessage,
  type Tool,
  type ToolChoice,
} from "@earendil-works/pi-ai";
import type { HomeMemoryCaptureReport } from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { agentHomes, agents, homeMemorySettings, sessions } from "../db/schema.ts";
import { readHome } from "../services/agent-homes.ts";
import { byId } from "../services/db-helpers.ts";
import { resolveModelContext } from "../services/model-context.ts";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export const listAutomaticHomes = () =>
  db
    .select({ agent_homes: agentHomes, home_memory_settings: homeMemorySettings })
    .from(agentHomes)
    .innerJoin(
      homeMemorySettings,
      and(
        eq(agentHomes.userId, homeMemorySettings.userId),
        eq(agentHomes.agentId, homeMemorySettings.agentId),
      ),
    )
    .innerJoin(agents, eq(agents.id, agentHomes.agentId))
    .where(
      and(
        eq(homeMemorySettings.mode, "automatic"),
        or(eq(agents.ownerUserId, agentHomes.userId), eq(agents.shared, true)),
      ),
    )
    .all();

export const emptyCaptureReport = (
  at: number,
  prev?: HomeMemoryCaptureReport | null,
): HomeMemoryCaptureReport => ({
  ...(prev?.lastTidy ? { lastTidy: prev.lastTidy } : {}),
  ...(prev?.lastDream ? { lastDream: prev.lastDream } : {}),
  ...(prev?.dreamedTo ? { dreamedTo: prev.dreamedTo } : {}),
  ...(prev?.judgedCore ? { judgedCore: prev.judgedCore } : {}),
  at,
  model: null,
  route: "none",
  stopReason: "not-called",
  candidates: 0,
  curated: 0,
  saved: 0,
  rejected: [],
  usage: null,
  error: null,
});

export function extractJsonText(text: string): string {
  const trimmed = text.trim();
  const body = (/```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)?.[1] ?? trimmed).trim();
  const start = body.indexOf("{"),
    end = body.lastIndexOf("}");
  return start >= 0 && end > start ? body.slice(start, end + 1).trim() : body;
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  const body = extractJsonText(text);
  if (!body.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const foldQuote = (v: string) =>
  v
    .normalize("NFKC")
    .replace(/['’‘ʼ`"“”]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
export const extractAssistantText = (m: Pick<AssistantMessage, "content">) =>
  m.content
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("");
export const resolveReasoning = (model: Parameters<typeof getSupportedThinkingLevels>[0]) => {
  const level = getSupportedThinkingLevels(model).includes("off")
    ? "off"
    : clampThinkingLevel(model, "low");
  return level === "off" ? undefined : level;
};

export function completeMemoryModel(
  resolved: Extract<Awaited<ReturnType<typeof resolveModelContext>>, { ok: true }>["value"],
  opts: {
    systemPrompt: string;
    userPrompt: string;
    timestamp?: number;
    maxTokens: number;
    timeoutMs: number;
    signal?: AbortSignal;
    tools?: Tool[];
    toolChoice?: ToolChoice;
  },
) {
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs);
  return resolved.modelRuntime.completeSimple(
    resolved.model,
    {
      systemPrompt: opts.systemPrompt,
      messages: [
        { role: "user", content: opts.userPrompt, timestamp: opts.timestamp ?? Date.now() },
      ],
      ...(opts.tools ? { tools: opts.tools } : {}),
    },
    {
      ...(opts.toolChoice ? { toolChoice: opts.toolChoice } : {}),
      maxTokens: opts.maxTokens,
      signal: opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal,
      timeoutMs: opts.timeoutMs,
      reasoning: resolveReasoning(resolved.model),
    },
  );
}

export async function askJsonModel(
  userId: string,
  agentId: string,
  prompt: string,
  resolveModel = resolveModelContext,
  timeoutMs = 30_000,
): Promise<string | null> {
  const home = readHome(userId, agentId);
  const modelRefId =
    (home ? byId(sessions, home.sessionId)?.modelRefId : undefined) ??
    byId(agents, agentId)?.defaultModelRefId ??
    null;
  if (!modelRefId) return null;
  const resolved = await resolveModel(userId, modelRefId);
  if (!resolved.ok) return null;
  try {
    const res = await completeMemoryModel(resolved.value, {
      systemPrompt: prompt,
      userPrompt: "Return the requested JSON object only.",
      maxTokens: 2048,
      timeoutMs,
    });
    return res.stopReason === "error" ? null : extractAssistantText(res);
  } catch {
    return null;
  }
}
