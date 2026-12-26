import { z } from "zod";
import { receiverCollaboration, assertReceiverAccess } from "../collaborations/access.ts";
import { db } from "../db/index.ts";
import { sessions, agents } from "../db/schema.ts";
import { eq } from "drizzle-orm";
import {
  defineExtension,
  wrapTool,
  type Extension,
  type ToolPark,
} from "@earendil-works/pi-durable";
import {
  createBashTool,
  type Context,
  type JsonValue,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "../effectors/pi-durable/index.ts";
import { AgentExecutionEnv } from "./execution-env.ts";
import { createFilesystemTools } from "./tool-providers/filesystem.ts";
import { createNetworkTools } from "./tool-providers/network.ts";
import { AgentMcpTools } from "./mcp-tools.ts";
import { createCarmelCodemode, type CodemodeHooks } from "./codemode-tool.ts";
import { browserHelpTool, guardBrowserHandoff } from "./browser-tools.ts";
import { browserControl } from "./browser-control.ts";
import { availableBuiltinSkillNames, builtinSkillTool } from "./builtin-skills.ts";
import { createKnowledgeTools } from "../knowledge/tools.ts";
import { redactSessionSecrets } from "./user-request-tools.ts";
import { isSandboxConfigured } from "./sandbox/runtime-client.ts";
import { helperReadTools } from "./helpers.ts";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";

export { remapContainerPath } from "./execution-env.ts";

type AgentRecord = typeof agents.$inferSelect;
const browserFreeTools = new Set(["request_browser_help", "ask_user_question", "request_secret"]);
const consultationTools = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "knowledge_search",
  "knowledge_read",
  "read_collaboration",
  "send_agent_message",
]);
const deferredTools = new Set([
  "list_scheduled_tasks",
  "update_scheduled_task",
  "delete_scheduled_task",
  "promote_secret",
  "list_collaborators",
  "read_collaboration",
  "cancel_collaboration",
  "list_subtasks",
  "stop_subtask",
  "send_subtask_update",
]);
const shellCoveredTools = new Set(["grep", "find", "ls"]);

export function createServerExecution(
  agent: AgentRecord,
  codemodeHooks?: CodemodeHooks,
  userId?: string,
  sessionId?: string,
) {
  const session = sessionId
    ? db.select().from(sessions).where(eq(sessions.id, sessionId)).get()
    : undefined;
  const collaboration = sessionId ? receiverCollaboration(sessionId, session?.issueId) : undefined;
  const consultation = collaboration?.kind === "consult";
  if (consultation)
    agent = {
      ...agent,
      codemodeEnabled: false,
      mcpServers: [],
      permissions: { ...agent.permissions, write: false, edit: false, bash: false, network: false },
    };
  const browserRevision = {
    revision: agent.permissions.bash ? browserControl(agent.environmentId).state.revision : 0,
  };
  const env = new AgentExecutionEnv(agent, { sessionId });
  const mcp = new AgentMcpTools(agent, env.environment, env.hostCwd, sessionId);
  const tools = createBuiltinTools(agent, env);
  const codemode = agent.codemodeEnabled ? createCarmelCodemode(codemodeHooks) : undefined;
  if (userId) tools.push(...createKnowledgeTools(userId, agent.id));

  return {
    env,
    extensions: codemode ? [codemode] : [],
    tools,
    async prepare(signal?: AbortSignal) {
      await mcp.connect({ signal });
      tools.push(...mcp.tools);
    },
    resolveTools(sessionTools: readonly ToolRegistration[] = []) {
      const overrides = new Set(sessionTools.map((t) => t.name));
      const available = [...tools.filter((t) => !overrides.has(t.name)), ...sessionTools].filter(
        (t) =>
          t.name !== "codemode" &&
          t.name !== "load_builtin_skill" &&
          (!consultation || consultationTools.has(t.name)),
      );
      if (!consultation && availableBuiltinSkillNames(agent).length)
        available.push(builtinSkillTool(agent, userId));
      if (agent.permissions.bash) available.push(browserHelpTool(agent, sessionId));
      const exposed = available
        .filter((t) => codemode || !t.callers || t.callers.includes("model"))
        .map((t) => exposeTool(t, agent, Boolean(codemode)));
      if (exposed.some(isDeferredForModel)) exposed.push(createToolSearchTool());
      return codemode ? [...exposed, ...codemode.tools!] : exposed;
    },
    guards(resolved: readonly ToolRegistration[]): Extension {
      const guard = (base: ToolRegistration) => {
        let tool =
          agent.permissions.bash && !browserFreeTools.has(base.name)
            ? guardBrowserHandoff(agent.environmentId, base, browserRevision)
            : base;
        if (collaboration) {
          const inner = tool;
          tool = {
            ...inner,
            async execute(args, api, context) {
              assertReceiverAccess(sessionId!, session?.issueId);
              return inner.execute(args, api, context);
            },
          };
        }
        return sessionId ? redactSessionSecrets(tool, sessionId, agent.environmentId) : tool;
      };
      return defineExtension({
        name: "carmel.guards",
        wraps: resolved.map((t) => wrapTool(t, guard)),
      });
    },
    async cleanup(context: Context) {
      try {
        await mcp.close();
      } finally {
        await env.cleanup(context);
      }
    },
  };
}

function exposeTool(tool: ToolRegistration, agent: AgentRecord, codemode: boolean) {
  const deferred =
    deferredTools.has(tool.name) ||
    (agent.permissions.bash && isSandboxConfigured() && shellCoveredTools.has(tool.name));
  const scriptOnly = codemode && !tool.callers && !helperReadTools.has(tool.name);
  const parameters =
    tool.parameters && typeof tool.parameters === "object" && "$schema" in tool.parameters
      ? (Object.fromEntries(
          Object.entries(tool.parameters).filter(([k]) => k !== "$schema"),
        ) as ToolRegistration["parameters"])
      : tool.parameters;
  if (!deferred && !scriptOnly && parameters === tool.parameters) return tool;
  return {
    ...tool,
    parameters,
    ...(deferred ? { deferred: true as const } : {}),
    ...(scriptOnly ? { callers: ["tools"] as const } : {}),
  };
}

const isDeferredForModel = (tool: ToolRegistration) =>
  tool.deferred && (!tool.callers || tool.callers.includes("model"));

export function deferredToolsInstruction(tools: readonly ToolRegistration[]) {
  const names = tools
    .filter((t) => isDeferredForModel(t) && !shellCoveredTools.has(t.name))
    .map((t) => t.name);
  return names.length
    ? `Load these with tool_search before calling them: ${names.join(", ")}.`
    : undefined;
}

export function defineJsonTool<T extends z.ZodType>(
  options: {
    name: string;
    description: string;
    schema: T;
    executionMode?: ToolRegistration["executionMode"];
    replay?: ToolRegistration["replay"];
    callers?: ToolRegistration["callers"];
    cancel?: ToolRegistration["cancel"];
    includeDetails?: boolean;
  } & (
    | {
        execute: (
          args: z.output<T>,
          api: ToolExecutionApi,
          context: Context,
        ) => unknown | Promise<unknown>;
        raw?: false;
      }
    | {
        execute: (
          args: z.output<T>,
          api: ToolExecutionApi,
          context: Context,
        ) => ToolExecutionResult | ToolPark | Promise<ToolExecutionResult | ToolPark>;
        raw: true;
      }
  ),
): ToolRegistration {
  return {
    name: options.name,
    description: options.description,
    parameters: z.toJSONSchema(options.schema, { io: "input", unrepresentable: "any" }),
    ...(options.executionMode ? { executionMode: options.executionMode } : {}),
    ...(options.replay ? { replay: options.replay } : {}),
    ...(options.callers ? { callers: options.callers } : {}),
    ...(options.cancel ? { cancel: options.cancel } : {}),
    async execute(args, api, context) {
      context.abortSignal?.throwIfAborted();
      const value = await options.execute(options.schema.parse(args), api, context);
      if (options.raw) return value as ToolExecutionResult | ToolPark;
      return {
        output: [{ type: "text", text: JSON.stringify(value) }],
        ...(options.includeDetails ? { details: value as JsonValue } : {}),
      };
    },
  };
}

export function createBuiltinTools(
  agent: AgentRecord,
  env = new AgentExecutionEnv(agent),
): ToolRegistration[] {
  const claimed = new Set<string>();
  return [
    ...createFilesystemTools(agent.permissions, env),
    ...(agent.permissions.bash ? [createBashTool()] : []),
    ...(agent.permissions.network ? createNetworkTools() : []),
  ].filter((t) => !claimed.has(t.name) && Boolean(claimed.add(t.name)));
}

export const createServerToolDefinitions = createBuiltinTools;
