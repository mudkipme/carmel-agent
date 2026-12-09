import { z } from "zod";
import { knowledgeSearchSchema, knowledgeReadSchema } from "@carmel-agent/shared";
import type { ToolRegistration } from "../effectors/pi-durable/index.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import { knowledgeEnabled, readKnowledge, searchKnowledge } from "./service.ts";

export function createKnowledgeTools(userId: string, agentId: string): ToolRegistration[] {
  const agent = readVisibleAgent(userId, agentId);
  if (!agent?.permissions.read || !knowledgeEnabled(agentId)) return [];
  const define = <T extends z.ZodType>(
    name: string,
    description: string,
    schema: T,
    run: (args: z.output<T>, signal?: AbortSignal) => Promise<unknown>,
  ): ToolRegistration => ({
    name,
    description,
    parameters: z.toJSONSchema(schema),
    executionMode: "parallel",
    replay: "safe",
    async execute(args, _api, context) {
      const text = JSON.stringify(await run(schema.parse(args), context?.abortSignal));
      return { output: [{ type: "text", text }], details: JSON.parse(text) };
    },
  });
  return [
    define(
      "knowledge_search",
      "Search this agent's registered reference documents (agent-wide; separate from private Home memory). Use fast/semantic/deep; cite links and verify with knowledge_read.",
      knowledgeSearchSchema,
      (args, signal) => searchKnowledge(userId, agentId, args, signal),
    ),
    define(
      "knowledge_read",
      "Read a current source document using sourceId and path from knowledge_search.",
      knowledgeReadSchema,
      (args) => readKnowledge(userId, agentId, args),
    ),
  ];
}
