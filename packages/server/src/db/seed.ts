import {
  getBuiltinModel,
  getBuiltinModels,
  getBuiltinProviders,
} from "@earendil-works/pi-ai/providers/all";
import type BetterSqlite3 from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { isDesktop } from "../desktop.ts";
import { environmentStorageDir } from "../paths.ts";
import * as schema from "./schema.ts";

export const now = () => Date.now();
export const id = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;

/** Insert the initial object graph only; existing data is left intact. */
export function seedDatabase(sqlite: BetterSqlite3.Database) {
  const existing = (
    sqlite.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }
  ).count;
  if (existing > 0) return;

  const db = drizzle(sqlite, { schema });
  const timestamp = now();
  db.transaction((tx) => {
    tx.insert(schema.users)
      .values({
        id: "user_self",
        name: "Local User",
        email: "user@local",
        role: "user",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    if (isDesktop()) return;

    const provider = getBuiltinProviders()[0] ?? "anthropic";
    const model =
      getBuiltinModels(provider as never)[0] ??
      getBuiltinModel("anthropic" as never, "claude-sonnet-4-20250514" as never);

    tx.insert(schema.providerConfigs)
      .values({
        id: "provider_default",
        userId: "user_self",
        label: `${provider} default`,
        provider,
        authType: "api_key",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    tx.insert(schema.modelRefs)
      .values({
        id: "model_default",
        ownerUserId: "user_self",
        shared: false,
        label: model?.name ?? "Claude Sonnet",
        provider,
        providerConfigId: "provider_default",
        modelId: model?.id ?? "claude-sonnet-4-20250514",
        api: model?.api ?? null,
        contextWindow: model?.contextWindow ?? null,
        maxTokens: model?.maxTokens ?? null,
        reasoning: model?.reasoning ?? false,
        input: model?.input ?? ["text"],
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    insertLocalAgent(tx, "user_self", "model_default", timestamp);
    tx.insert(schema.sessions)
      .values({
        id: "session_initial",
        title: "Initial session",
        userId: "user_self",
        agentId: "agent_self",
        modelRefId: "model_default",
        thinkingLevel: "off",
        revision: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
  });
}

export function insertLocalAgent(
  tx: Pick<BetterSQLite3Database, "insert">,
  userId: string,
  modelRefId: string,
  timestamp: number,
) {
  tx.insert(schema.environments)
    .values({
      id: "agent_self",
      ownerUserId: userId,
      name: "Local Agent",
      storageDir: environmentStorageDir("agent_self"),
      mounts: [],
      network: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
  tx.insert(schema.agents)
    .values({
      id: "agent_self",
      ownerUserId: userId,
      shared: false,
      name: "Local Agent",
      description: "Default local coding and research agent",
      environmentId: "agent_self",
      systemPrompt:
        "You are Carmel, a pragmatic local agent harness. Work carefully, explain tradeoffs concisely, and preserve user intent.",
      promptTemplates: [
        {
          id: "template_review",
          name: "Review",
          body: "Review this change for behavioral risks, regressions, and missing tests.",
        },
        {
          id: "template_plan",
          name: "Plan",
          body: "Create a concrete implementation plan with risks and verification steps.",
        },
      ],
      permissions: { read: true, write: true, edit: true, bash: false, network: false },
      defaultModelRefId: modelRefId,
      defaultThinkingLevel: "off",
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
}
