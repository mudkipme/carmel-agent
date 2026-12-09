import {
  BACKGROUND_CONTEXT,
  loadPromptTemplates,
  loadSkills,
  type ExecutionEnv,
  type PromptTemplate,
  type PromptTemplateDiagnostic,
  type Skill,
  type SkillDiagnostic,
} from "../effectors/pi-durable/index.ts";
import { resolve } from "node:path";
import type { agents } from "../db/schema.ts";
import { loadBuiltinSkills } from "./builtin-skills.ts";

const ctx = BACKGROUND_CONTEXT;
type ContextFile = { path: string; content: string };
type ContextDiagnostic = {
  type: "warning";
  code: "file_info_failed" | "read_failed";
  message: string;
  path: string;
};
export type AgentResources = {
  skills: Skill[];
  promptTemplates: PromptTemplate[];
  contextFiles: ContextFile[];
  diagnostics: Array<SkillDiagnostic | PromptTemplateDiagnostic | ContextDiagnostic>;
};

const sortByName = <T extends { name: string }>(items: T[]) =>
  [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

export async function loadAgentResources(
  agent: typeof agents.$inferSelect,
  env: ExecutionEnv,
): Promise<AgentResources> {
  const cwd = env.cwd;
  const [skillRes, promptRes, contextRes, builtins] = await Promise.all([
    loadSkills(env, resolve(cwd, ".agents", "skills"), ctx),
    loadPromptTemplates(env, resolve(cwd, ".pi", "prompts"), ctx),
    loadWorkspaceContext(env, cwd),
    loadBuiltinSkills(agent),
  ]);
  return {
    // Stable sort keeps the cached prompt prefix deterministic; built-ins win name collisions.
    skills: sortByName([
      ...skillRes.skills.filter((s) => !builtins.some((b) => b.name === s.name)),
      ...builtins,
    ]),
    promptTemplates: sortByName(promptRes.promptTemplates),
    contextFiles: contextRes.contextFiles,
    diagnostics: [...skillRes.diagnostics, ...promptRes.diagnostics, ...contextRes.diagnostics],
  };
}

async function loadWorkspaceContext(
  env: ExecutionEnv,
  cwd: string,
): Promise<{ contextFiles: ContextFile[]; diagnostics: ContextDiagnostic[] }> {
  const diagnostics: ContextDiagnostic[] = [];
  for (const name of ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) {
    const path = resolve(cwd, name);
    const info = await env.fileInfo(path, ctx);
    if (!info.ok) {
      if (info.error.code !== "not_found")
        diagnostics.push({
          type: "warning",
          code: "file_info_failed",
          message: info.error.message,
          path,
        });
      continue;
    }
    const content = await env.readTextFile(path, ctx);
    if (!content.ok) {
      diagnostics.push({
        type: "warning",
        code: "read_failed",
        message: content.error.message,
        path,
      });
      continue;
    }
    return { contextFiles: [{ path, content: content.value }], diagnostics };
  }
  return { contextFiles: [], diagnostics };
}
