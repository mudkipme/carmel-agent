import {
  createFindTool as createPiFindTool,
  createGrepTool as createPiGrepTool,
  createLsTool as createPiLsTool,
} from "@earendil-works/pi-coding-agent";
import {
  BACKGROUND_CONTEXT as ctx,
  createEditTool,
  createReadTool,
  createWriteTool,
  getOrThrow,
  type ToolRegistration,
  type AgentTool,
} from "../../effectors/pi-durable/index.ts";
import type { AgentExecutionEnv } from "../execution-env.ts";

function asDurableTool<T extends object>(tool: AgentTool<T>): ToolRegistration<T> {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    replay: "safe",
    async execute(args, api, context) {
      const result = await tool.execute(api.callId, args, context.abortSignal);
      return { output: result.content, details: result.details };
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function authorizedSearchTool(tool: AgentTool<any>, env: AgentExecutionEnv) {
  return asDurableTool({
    ...tool,
    async execute(toolCallId, params, signal, onUpdate) {
      const args = params as { path?: string };
      const path = env.resolveAuthorizedPath(args.path || ".", "read");
      try {
        // Pi's host-side find has no guarded lookup for alternate spellings.
        if (tool.name === "find") getOrThrow(await env.fileInfo(path, ctx));
        return await tool.execute(toolCallId, { ...args, path }, signal, onUpdate);
      } catch (error) {
        throw env.toAgentError(error);
      }
    },
  });
}

export function createFilesystemTools(
  permissions: { readonly read: boolean; readonly write: boolean; readonly edit: boolean },
  env: AgentExecutionEnv,
): ToolRegistration[] {
  const followedIsDir = async (path: string) => {
    const canonical = await env.canonicalPath(path, ctx);
    if (!canonical.ok && canonical.error.code === "not_found")
      throw Object.assign(new Error(canonical.error.message), { code: "ENOENT" });
    return getOrThrow(await env.fileInfo(getOrThrow(canonical), ctx)).kind === "directory";
  };
  const tools: ToolRegistration[] = [];
  if (permissions.read) {
    tools.push(
      createReadTool(),
      authorizedSearchTool(
        createPiGrepTool(env.hostCwd, { operations: { isDirectory: followedIsDir } }),
        env,
      ),
      authorizedSearchTool(createPiFindTool(env.hostCwd), env),
      asDurableTool(
        createPiLsTool(env.cwd, {
          operations: {
            exists: async (p) => getOrThrow(await env.exists(p, ctx)),
            stat: async (p) => {
              const isDir = await followedIsDir(p);
              return { isDirectory: () => isDir };
            },
            readdir: async (p) => getOrThrow(await env.listDir(p, ctx)).map((e) => e.name),
          },
        }),
      ),
    );
  }
  if (permissions.write) tools.push(createWriteTool());
  if (permissions.edit) tools.push(createEditTool());
  return tools;
}
