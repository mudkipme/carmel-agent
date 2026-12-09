import { createRouter, mount, queryParam } from "../openapi/routes.ts";
import { GitFileDiffSchema, GitStatusSchema } from "../openapi/schemas.ts";
import type { GitChangeArea } from "@carmel-agent/shared";
import { BACKGROUND_CONTEXT } from "../effectors/pi-durable/index.ts";
import type { agents } from "../db/schema.ts";
import { errorMessage, HttpError } from "../errors.ts";
import { AgentExecutionEnv } from "../runtime/execution-env.ts";
import { isGitRequestError, readGitFileDiff, readGitStatus } from "../runtime/git-workspace.ts";
import { isSandboxConfigured } from "../runtime/sandbox/runtime-client.ts";

type ReadVisibleAgent = (userId: string, agentId: string) => typeof agents.$inferSelect | undefined;
const AREAS: readonly GitChangeArea[] = ["staged", "unstaged", "untracked", "conflicted"];

export function createAgentGitRoute(readVisibleAgent: ReadVisibleAgent) {
  const route = createRouter();
  const on = mount(route, "Files", [403, 404, 502, 503]);

  on(
    "GET /{id}/git/status getAgentGitStatus",
    {
      description:
        "Read-only working-tree status of the repository containing the agent's working directory. Runs git in the agent's sandbox.",
      ok: [GitStatusSchema, "Status"],
    },
    (c) => withGitEnv(readVisibleAgent, c.get("user").id, c.req.param("id"), readGitStatus),
  );

  on(
    "GET /{id}/git/diff getAgentGitDiff",
    {
      q: [
        queryParam("path", { type: "string" }, { required: true }),
        queryParam("area", { type: "string", enum: [...AREAS] }, { required: true }),
        "originalPath",
      ],
      ok: [GitFileDiffSchema, "Both sides of one file's change"],
      errors: [400, 403, 404, 502, 503],
    },
    (c) => {
      const path = c.req.query("path");
      const area = c.req.query("area") as GitChangeArea | undefined;
      return withGitEnv(readVisibleAgent, c.get("user").id, c.req.param("id"), (env) => {
        if (!path || !area || !AREAS.includes(area))
          throw new HttpError("path and area are required.", 400);
        return readGitFileDiff(env, {
          path,
          area,
          originalPath: c.req.query("originalPath") || undefined,
        });
      });
    },
  );

  return route;
}

async function withGitEnv<T>(
  readVisibleAgent: ReadVisibleAgent,
  userId: string,
  agentId: string,
  run: (env: AgentExecutionEnv) => Promise<T>,
) {
  const agent = readVisibleAgent(userId, agentId);
  if (!agent) throw new HttpError("Agent not found.", 404);
  if (!agent.permissions.read)
    throw new HttpError("Read permission is disabled for this agent.", 403);
  if (!isSandboxConfigured())
    throw new HttpError(
      "Changes are read with git inside the agent's sandbox, and no container runtime is reachable. " +
        "An administrator can start the rootless Podman socket or set CARMEL_PODMAN_SOCKET.",
      503,
    );
  const env = new AgentExecutionEnv(agent);
  try {
    return await run(env);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(errorMessage(err), isGitRequestError(err) ? 400 : 502);
  } finally {
    await env.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
  }
}
