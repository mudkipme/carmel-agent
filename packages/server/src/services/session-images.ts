import type { AgentMessage } from "@earendil-works/pi-agent-core";
import * as Shared from "@carmel-agent/shared";
import { readPiSessionMessageEntry } from "./pi-session-storage.ts";

export async function entryImageResponse(
  sessionId: string,
  entryId: string,
  index: number,
  toolResult: boolean,
  cacheControl = "private, max-age=31536000, immutable",
) {
  const message =
    Number.isInteger(index) && index >= 0
      ? await readPiSessionMessageEntry(sessionId, entryId)
      : undefined;
  const part = pickImagePart(message, index, toolResult);
  if (!part) return undefined;
  const body = Buffer.from(
    part.data.includes(",") ? part.data.split(",", 2)[1]! : part.data,
    "base64",
  );
  return new Response(body, {
    headers: {
      "cache-control": cacheControl,
      "content-length": String(body.byteLength),
      "content-type": part.mimeType.startsWith("image/") ? part.mimeType : "image/png",
    },
  });
}

function pickImagePart(message: AgentMessage | undefined, index: number, toolResult: boolean) {
  const msg = message as { role?: string; content?: unknown } | undefined;
  if (!msg || (toolResult && msg.role !== "toolResult") || !Array.isArray(msg.content))
    return undefined;
  const part = toolResult
    ? msg.content[index]
    : msg.content.filter((p) => Shared.isRecord(p) && p.type === "image")[index];
  if (!Shared.isRecord(part) || part.type !== "image" || typeof part.data !== "string")
    return undefined;
  return {
    data: part.data,
    mimeType: typeof part.mimeType === "string" ? part.mimeType : "image/png",
  };
}
