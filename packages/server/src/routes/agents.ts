import { z } from "zod";
import { eq, inArray } from "drizzle-orm";
import { skillCommandName, slashCommandText } from "@carmel-agent/shared";
import * as S from "../openapi/schemas.ts";
import { activeRunConflict, createRouter, mount } from "../openapi/routes.ts";
import { db } from "../db/index.ts";
import * as T from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { BACKGROUND_CONTEXT } from "../effectors/pi-durable/index.ts";
import { errorMessage, HttpError } from "../errors.ts";
import { purgeHomeMemoryIndex } from "../home-memory/index.ts";
import { deleteIssuesForAgent } from "../issues/service.ts";
import { deleteAgentKnowledge } from "../knowledge/service.ts";
import { browserControl } from "../runtime/browser-control.ts";
import { AgentExecutionEnv } from "../runtime/execution-env.ts";
import { AgentMcpTools } from "../runtime/mcp-tools.ts";
import { loadAgentResources } from "../runtime/resources.ts";
import { closeEnvironmentBrowsers } from "../runtime/sandbox/browser-sessions.ts";
import { resolveAgentWorkspace } from "../runtime/sandbox/container-manager.ts";
import { isSandboxConfigured } from "../runtime/sandbox/runtime-client.ts";
import { serializeAgentSettings, serializePublicAgent } from "../serializers.ts";
import { readActiveRunLeaseForAgent } from "../services/active-run-lease.ts";
import * as access from "../services/agent-access.ts";
import { deleteAgentTasksForAgent } from "../services/agent-tasks.ts";
import * as envs from "../services/environments.ts";
import { deletePiSessions } from "../services/pi-session-storage.ts";
import { assertNoActiveRun } from "./active-run-conflict.ts";
import { createAgentFilesRoute } from "./agent-files.ts";
import { createAgentGitRoute } from "./agent-git.ts";

export function createAgentRoutes() {
  const route = createRouter();
  const on = mount(route, "Agents");

  on(
    "PUT /agents/{id} upsertAgent",
    { body: S.AgentRequestSchema, ok: [S.AgentConfigSchema, "Redacted agent"], errors: [404, 409] },
    async (c) => {
      const user = c.get("user");
      const agent = c.req.valid("json");
      const agentId = c.req.param("id");
      const current = readAgent(agentId);
      if (current && current.ownerUserId !== user.id) throw new HttpError("Agent not found.", 404);
      if (current) assertNoActiveRun(readActiveRunLeaseForAgent(agentId));
      const chosenEnv = agent.environmentId
        ? envs.readOwnedEnvironment(user.id, agent.environmentId)
        : undefined;
      if (agent.environmentId && !chosenEnv) throw new HttpError("Environment not found.", 404);
      const workingDir = envs.resolveAgentWorkingDir(
        chosenEnv ?? (current ? envs.readEnvironment(current.environmentId) : undefined),
        agent.workingDir,
      );
      const defaultModelRef = access.readUsableModelRef(user.id, agent.defaultModelRefId);
      if (!defaultModelRef) throw new HttpError("Model not found.", 404);
      const defaultThinkingLevel = access.resolveSupportedThinkingLevel(
        defaultModelRef,
        agent.defaultThinkingLevel ?? "off",
      );
      const timestamp = now();
      const environmentId = db.transaction(() => {
        const envId =
          agent.environmentId ??
          current?.environmentId ??
          envs.writeEnvironment(user, { name: agent.name, mounts: [], network: false }).id;
        const fields = {
          ownerUserId: user.id,
          shared: agent.shared,
          name: agent.name,
          icon: agent.icon ?? current?.icon ?? "bot",
          color: agent.color ?? current?.color ?? null,
          description: agent.description,
          environmentId: envId,
          workingDir,
          systemPrompt: agent.systemPrompt,
          promptTemplates: agent.promptTemplates,
          permissions: agent.permissions,
          codemodeEnabled: agent.codemodeEnabled,
          generativeUiEnabled: agent.generativeUiEnabled,
          mcpServers: agent.mcpServers,
          defaultModelRefId: agent.defaultModelRefId,
          defaultThinkingLevel,
          updatedAt: timestamp,
        };
        db.insert(T.agents)
          .values({ ...agent, ...fields, id: agentId, createdAt: current?.createdAt ?? timestamp })
          .onConflictDoUpdate({ target: T.agents.id, set: fields })
          .run();
        if (current && current.environmentId !== envId) {
          const agentSessions = db
            .select({ id: T.sessions.id })
            .from(T.sessions)
            .where(eq(T.sessions.agentId, agentId));
          db.update(T.environmentSecrets)
            .set({ environmentId: envId })
            .where(inArray(T.environmentSecrets.sessionId, agentSessions))
            .run();
        }
        return envId;
      });
      if (
        current &&
        (current.environmentId !== environmentId ||
          current.permissions.bash !== agent.permissions.bash)
      )
        dropBrowsers(current.environmentId);
      if (current && current.environmentId !== environmentId) {
        const prev = envs.readEnvironment(current.environmentId);
        if (prev && envs.environmentAgents(prev.id).length === 0)
          await envs.deleteEnvironment(prev);
      }
      return serializePublicAgent(readAgent(agentId)!);
    },
  );

  on("DELETE /agents/{id} deleteAgent", { ok: true, errors: [404, 409] }, async (c) => {
    const agentId = c.req.param("id");
    const agent = requireOwnedAgent(agentId, c.get("user").id);
    assertNoActiveRun(readActiveRunLeaseForAgent(agentId));
    deleteAgentTasksForAgent(agentId);
    deleteIssuesForAgent(agentId);
    await deleteAgentKnowledge(agentId);
    for (const home of db
      .select()
      .from(T.homeMemorySettings)
      .where(eq(T.homeMemorySettings.agentId, agentId))
      .all())
      await purgeHomeMemoryIndex(home.userId, agentId);
    await deletePiSessions(
      db.select().from(T.sessions).where(eq(T.sessions.agentId, agentId)).all(),
    );
    db.delete(T.agentHomes).where(eq(T.agentHomes.agentId, agentId)).run();
    db.delete(T.sessions).where(eq(T.sessions.agentId, agentId)).run();
    db.delete(T.agents).where(eq(T.agents.id, agentId)).run();
    const env = envs.readAgentEnvironment(agent);
    if (envs.environmentAgents(env.id).length === 0) await envs.deleteEnvironment(env);
    else dropBrowsers(env.id);
  });

  on(
    "GET /agents/{id}/settings getAgentSettings",
    { ok: [S.AgentConfigSchema, "Owner settings"], errors: [403, 404] },
    (c) =>
      serializeAgentSettings(
        requireOwnedAgent(c.req.param("id"), c.get("user").id, "Agent settings are owner-only."),
      ),
  );

  on(
    "POST /agents/{id}/mcp/test testAgentMcpServer",
    {
      body: S.McpServerSchema,
      ok: [
        z.object({ tools: z.array(z.object({ name: z.string(), label: z.string() })) }),
        "Discovered MCP tools",
      ],
      errors: [400, 403, 404],
      responses: { 409: activeRunConflict },
    },
    async (c) => {
      const agent = requireOwnedAgent(
        c.req.param("id"),
        c.get("user").id,
        "MCP settings are owner-only.",
      );
      assertNoActiveRun(readActiveRunLeaseForAgent(agent.id));
      const server = c.req.valid("json");
      const perm = server.transport === "http" ? "network" : "bash";
      if (!agent.permissions[perm])
        throw new HttpError(`Enable and save ${perm} permission before testing this server.`, 403);
      const env = envs.readAgentEnvironment(agent);
      const mcp = new AgentMcpTools(
        { ...agent, mcpServers: [{ ...server, enabled: true, tools: undefined }] },
        env,
        resolveAgentWorkspace(agent, env).hostPath,
      );
      try {
        await mcp.connect({ signal: c.req.raw.signal });
        return { tools: mcp.discoveredTools };
      } catch (err) {
        throw new HttpError(errorMessage(err), 400);
      } finally {
        await mcp.close();
      }
    },
  );

  on(
    "GET /agents/{id}/commands getAgentCommands",
    { ok: [z.object({ commands: z.array(S.AgentSlashCommandSchema) }), "Commands"], errors: [404] },
    async (c) => {
      const agent = requireVisibleAgent(c.get("user").id, c.req.param("id"));
      const env = new AgentExecutionEnv(agent);
      const resources = await loadAgentResources(agent, env).finally(() =>
        env.cleanup(BACKGROUND_CONTEXT),
      );
      return {
        commands: [
          ...resources.promptTemplates.map((p) => ({
            name: p.name,
            description: p.description,
            source: "prompt" as const,
            commandText: slashCommandText(p.name),
          })),
          ...agent.promptTemplates.map((t) => ({
            name: t.name,
            description: t.body,
            source: "prompt" as const,
            commandText: t.body,
          })),
          ...resources.skills.map((s) => ({
            name: skillCommandName(s.name),
            description: s.description,
            source: "skill" as const,
            commandText: slashCommandText(skillCommandName(s.name)),
            sourcePath: s.filePath,
          })),
        ].sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
  );

  on(
    "GET /agents/{id}/browser getAgentBrowserStatus",
    {
      description:
        "Shared browser control state. Requires visibility of the agent and bash permission. Does not launch a browser.",
      ok: [
        z.object({
          available: z.boolean(),
          control: z.object({
            phase: z.enum(["agent", "pausing", "waiting", "human"]),
            reason: z.string().optional(),
            controllerName: z.string().optional(),
            revision: z.number().int(),
          }),
        }),
        "Browser availability and handoff state",
      ],
      errors: [403, 404],
    },
    (c) => {
      const agent = requireVisibleAgent(c.get("user").id, c.req.param("id"));
      if (!agent.permissions.bash)
        throw new HttpError("Browser access requires bash permission.", 403);
      return {
        control: browserControl(agent.environmentId).state,
        available: isSandboxConfigured(),
      };
    },
  );

  route.route("/agents", createAgentFilesRoute(access.readVisibleAgent));
  route.route("/agents", createAgentGitRoute(access.readVisibleAgent));
  return route;
}

const readAgent = (id: string) => db.select().from(T.agents).where(eq(T.agents.id, id)).get();

function requireOwnedAgent(id: string, userId: string, forbiddenMsg?: string) {
  const agent = readAgent(id);
  if (!agent || (!forbiddenMsg && agent.ownerUserId !== userId))
    throw new HttpError("Agent not found.", 404);
  if (agent.ownerUserId !== userId) throw new HttpError(forbiddenMsg!, 403);
  return agent;
}

function requireVisibleAgent(userId: string, id: string) {
  const agent = access.readVisibleAgent(userId, id);
  if (!agent) throw new HttpError("Agent not found.", 404);
  return agent;
}

function dropBrowsers(envId: string) {
  closeEnvironmentBrowsers(envId);
  envs.releaseUnusedBrowserControl(envId);
}
