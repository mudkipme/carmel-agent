import { z } from "zod";
import { imPlatformSchema, type ImPlatform } from "@carmel-agent/shared";
import type { ToolRegistration } from "../effectors/pi-durable/index.ts";
import { sessionHome } from "../services/agent-homes.ts";
import { publishHomeEvent } from "../services/home-events.ts";
import { enqueueImMessage, listImIntegrations, resolveNotificationIntegration } from "./service.ts";

export function notificationPlatforms(userId: string, agentId: string): ImPlatform[] {
  try {
    return listImIntegrations(userId, agentId)
      .filter((i) => i.enabled && i.proactive && i.senderId)
      .map((i) => i.platform);
  } catch {
    return [];
  }
}

const sendSchema = z
  .object({
    text: z.string().trim().min(1).max(100_000).describe("The message to send to this user."),
    platform: imPlatformSchema
      .optional()
      .describe("Choose a connected platform; omit only if unambiguous."),
  })
  .strict();

export function createSendUserMessageTool(context: {
  userId: string;
  agentId: string;
  sessionId: string;
}): ToolRegistration {
  return {
    name: "send_user_message",
    description:
      "Send a proactive private IM message to the current user via their paired integration (including from scheduled tasks). Queued is not confirmed delivery; never include secrets or internal thinking.",
    parameters: z.toJSONSchema(sendSchema),
    executionMode: "sequential",
    replay: "safe",
    async execute(args, api, executionContext) {
      executionContext.abortSignal?.throwIfAborted();
      const input = sendSchema.parse(args);
      const integration = resolveNotificationIntegration(
        context.userId,
        context.agentId,
        input.platform,
      );
      const key = `tool:${context.sessionId}:${api.taskId}`;
      const event = !sessionHome(context.sessionId)
        ? publishHomeEvent(context.userId, context.agentId, {
            sourceKey: key,
            kind: "notification",
            text: `${input.text}\n\n[View run](/agents/${context.agentId}/sessions/${context.sessionId})`,
          })
        : undefined;
      const delivery = enqueueImMessage(
        integration.id,
        input.text,
        key,
        true,
        context.sessionId,
        event?.id,
      );
      return { output: [{ type: "text", text: JSON.stringify(delivery) }], details: delivery };
    },
  };
}

export function messagingInstructions(platforms: ImPlatform[], requested?: ImPlatform) {
  return [
    `Private IM platforms for this user and agent: ${platforms.join(", ") || "none available"}.`,
    "Use send_user_message for requested reminders, task results, or alerts to this user only. Never invent chat IDs. Pending means queued, not delivered.",
    requested
      ? `The saved notification destination is ${requested}. When conditions require notification, call send_user_message with platform '${requested}', not just a final answer.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
