import {
  BACKGROUND_CONTEXT,
  formatSkillInvocation,
  loadSkills,
  type ToolRegistration,
  type Skill,
} from "../effectors/pi-durable/index.ts";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { fileURLToPath } from "node:url";
import type { AgentPermissions } from "@carmel-agent/shared";
import { knowledgeEnabled } from "../knowledge/service.ts";
import { readVisibleAgent } from "../services/agent-access.ts";

const directory = fileURLToPath(new URL("../../skills/", import.meta.url));
type AgentCapabilities = { id: string; permissions: AgentPermissions };
export const hasBrowserSkill = (agent: AgentCapabilities) =>
  agent.permissions.bash && agent.permissions.network;
const registry = [
  { name: "agent-browser", available: hasBrowserSkill },
  {
    name: "knowledge-search",
    available: (a: AgentCapabilities) => a.permissions.read && knowledgeEnabled(a.id),
  },
].map((e) => ({
  ...e,
  filePath: fileURLToPath(new URL(`../../skills/${e.name}/SKILL.md`, import.meta.url)),
}));
let bundled: Promise<Skill[]> | undefined;

export const availableBuiltinSkillNames = (agent: AgentCapabilities) =>
  registry.filter((e) => e.available(agent)).map((e) => e.name);

export async function loadBuiltinSkills(agent: AgentCapabilities): Promise<Skill[]> {
  const names = new Set(availableBuiltinSkillNames(agent));
  if (!names.size) return [];
  bundled ??= (async () => {
    const env = new NodeExecutionEnv({ cwd: directory });
    try {
      const res = await loadSkills(env, directory, BACKGROUND_CONTEXT);
      if (
        res.diagnostics.length ||
        res.skills.length !== registry.length ||
        registry.some(
          (e) => !res.skills.some((s) => s.name === e.name && s.filePath === e.filePath),
        )
      )
        throw new Error("A bundled built-in skill is missing or invalid.");
      return res.skills;
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT);
    }
  })();
  return (await bundled).filter((s) => names.has(s.name)).map((s) => ({ ...s, source: "builtin" }));
}

export const isBuiltinSkill = (skill: Skill) =>
  registry.some((e) => skill.name === e.name && skill.filePath === e.filePath);

export function formatBuiltinSkillsForSystemPrompt(skills: Skill[]) {
  const builtins = skills.filter(isBuiltinSkill);
  return builtins.length
    ? "Before matching work, use load_builtin_skill to load the named built-in guide. Built-ins are app resources; do not read their server paths with bash or workspace file tools.\n" +
        builtins.map(({ name, description }) => JSON.stringify({ name, description })).join("\n")
    : "";
}

export function builtinSkillTool(agent: AgentCapabilities, userId?: string): ToolRegistration {
  const names = availableBuiltinSkillNames(agent);
  return {
    name: "load_builtin_skill",
    replay: "safe",
    description: `Load a built-in skill's instructions by name before using its workflow. Available skills: ${names.join(", ")}.`,
    parameters: {
      type: "object",
      properties: { name: { type: "string", enum: names } },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(args, _api, context) {
      context.abortSignal?.throwIfAborted();
      const name = (args as { name: string }).name;
      const current =
        name === "knowledge-search" && userId ? readVisibleAgent(userId, agent.id) : agent;
      const skill = current && (await loadBuiltinSkills(current)).find((s) => s.name === name);
      if (!skill) throw new Error("Built-in skill is unavailable for this agent.");
      return { output: [{ type: "text", text: formatSkillInvocation(skill) }], details: {} };
    },
  };
}
