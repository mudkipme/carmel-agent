import { eq } from "drizzle-orm";
import { agents, knowledgeConfigs } from "../db/schema.ts";
import { findOne } from "../services/db-helpers.ts";
import { knowledgeModelPlan } from "./index-runner.ts";

export async function knowledgeShellResources() {
  const plan = await knowledgeModelPlan();
  return {
    env: { QMD_EMBED_MODEL: plan.model?.containerPath ?? plan.embeddingModel },
    mounts: [
      { source: plan.modelCacheDir, target: "/home/agent/.cache/qmd/models", readOnly: true },
      ...(plan.model
        ? [{ source: plan.model.hostPath, target: plan.model.containerPath, readOnly: true }]
        : []),
    ],
    modelRevision: plan.model?.revision,
  };
}

export type KnowledgeShellResources = Awaited<ReturnType<typeof knowledgeShellResources>>;

export function knowledgeShellEnv(agent: typeof agents.$inferSelect) {
  const settings = agent.permissions?.read
    ? findOne(knowledgeConfigs, eq(knowledgeConfigs.agentId, agent.id))?.settings
    : undefined;
  const backend = settings?.acceleration === "cpu" ? "false" : (settings?.acceleration ?? "auto");
  return { QMD_LLAMA_GPU: backend, NODE_LLAMA_CPP_GPU: backend };
}
