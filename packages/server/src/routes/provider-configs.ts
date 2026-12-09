import { z } from "zod";
import { eq } from "drizzle-orm";
import * as Shared from "@carmel-agent/shared";
import * as S from "../openapi/schemas.ts";
import { createRouter, mount, queryParam } from "../openapi/routes.ts";
import { requireAdmin } from "../auth.ts";
import { db } from "../db/index.ts";
import { modelRefs, providerConfigs } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { errorMessage, HttpError } from "../errors.ts";
import * as oauth from "../runtime/oauth-flows.ts";
import { protectJsonSecret, protectSecret, revealSecret } from "../security.ts";
import { serializeProviderConfig } from "../serializers.ts";
import { readActiveRunLeaseForProviderConfig } from "../services/active-run-lease.ts";
import * as access from "../services/agent-access.ts";
import { readBootstrapPayload } from "../services/bootstrap.ts";
import { readProviderModels } from "../services/model-catalog.ts";
import { listOllamaModels, listOpenAICompatibleModels } from "../services/provider-auth.ts";
import { assertNoActiveRun } from "./active-run-conflict.ts";

export function createProviderConfigRoutes() {
  const route = createRouter();
  const on = mount(route, "Providers");
  const onAdmin = mount(route, "Providers", { middleware: requireAdmin });

  onAdmin(
    "PUT /provider-configs/{id} upsertProviderConfig",
    { body: S.ProviderRequestSchema, ok: [S.ProviderConfigSchema, "Provider"], errors: [400, 409] },
    (c) => {
      const userId = c.get("user").id;
      const id = c.req.param("id");
      const cfg = c.req.valid("json");
      const openAICompat = cfg.provider === Shared.OPENAI_COMPATIBLE_PROVIDER;
      if (openAICompat && !cfg.baseUrl?.trim())
        throw new HttpError("An OpenAI-compatible provider needs a base URL.", 400);
      const api: Shared.OpenAICompatibleApi | null = openAICompat
        ? (cfg.api ?? (Shared.DEFAULT_MODEL_API as Shared.OpenAICompatibleApi))
        : null;
      const timestamp = now();
      const current = readProviderConfig(id);
      if (current) assertNoActiveRun(readActiveRunLeaseForProviderConfig(current.id));

      const authType = cfg.authType ?? current?.authType ?? "api_key";
      const fields = {
        userId,
        label: cfg.label,
        provider: cfg.provider,
        authType,
        apiKey:
          authType === "api_key" ? protectSecret(cfg.apiKey ?? current?.apiKey ?? null) : null,
        oauthCredential:
          authType === "oauth" ? protectJsonSecret(current?.oauthCredential ?? null) : null,
        baseUrl: cfg.baseUrl,
        api,
        updatedAt: timestamp,
      };
      db.insert(providerConfigs)
        .values({ ...cfg, ...fields, id, createdAt: current?.createdAt ?? timestamp })
        .onConflictDoUpdate({ target: providerConfigs.id, set: fields })
        .run();
      return serializeProviderConfig(readProviderConfig(id)!);
    },
  );

  on(
    "GET /provider-configs/{id}/models listProviderModels",
    {
      q: [queryParam("refresh", { type: "boolean" })],
      ok: [z.array(S.ProviderModelSchema), "Models"],
      errors: [404, 502],
    },
    async (c) => {
      const cfg = requireProviderConfig(c.req.param("id"));
      if (
        cfg.provider !== Shared.OLLAMA_PROVIDER &&
        cfg.provider !== Shared.OPENAI_COMPATIBLE_PROVIDER
      )
        return readProviderModels(
          cfg,
          c.req.query("refresh") === "true" ? { allowNetwork: true, force: true } : {},
        );
      try {
        return cfg.provider === Shared.OLLAMA_PROVIDER
          ? await listOllamaModels(cfg.baseUrl ?? Shared.DEFAULT_OLLAMA_BASE_URL)
          : await listOpenAICompatibleModels(cfg.baseUrl ?? "", revealSecret(cfg.apiKey));
      } catch (err) {
        throw new HttpError(errorMessage(err, "Unable to discover provider models."), 502);
      }
    },
  );

  on(
    "GET /oauth/providers listOAuthProviders",
    { ok: [z.array(S.OAuthProviderSchema), "OAuth providers"] },
    () => oauth.listOAuthProviders(),
  );

  onAdmin(
    "POST /provider-configs/{id}/oauth/login startProviderOAuth",
    { ok: [S.OAuthFlowSchema, "OAuth flow"], errors: [400, 404] },
    async (c) => {
      const cfg = requireProviderConfig(c.req.param("id"));
      try {
        return await oauth.startOAuthLoginFlow(c.get("user").id, cfg);
      } catch (err) {
        throw new HttpError(errorMessage(err), 400);
      }
    },
  );

  onAdmin(
    "GET /oauth/flows/{id} getOAuthFlow",
    { ok: [S.OAuthFlowSchema, "OAuth flow"], errors: [404] },
    (c) => {
      const flow = oauth.readOAuthLoginFlow(c.get("user").id, c.req.param("id"));
      if (!flow) throw new HttpError("OAuth flow not found.", 404);
      return flow;
    },
  );

  onAdmin(
    "POST /oauth/flows/{id}/input submitOAuthInput",
    {
      body: Shared.oauthInputRequestSchema,
      ok: [S.OAuthFlowSchema, "OAuth flow"],
      errors: [400, 404],
    },
    (c) => {
      let flow: ReturnType<typeof oauth.submitOAuthLoginFlowInput>;
      try {
        flow = oauth.submitOAuthLoginFlowInput(
          c.get("user").id,
          c.req.param("id"),
          c.req.valid("json").value ?? "",
        );
      } catch (err) {
        throw new HttpError(errorMessage(err), 400);
      }
      if (!flow) throw new HttpError("OAuth flow not found.", 404);
      return flow;
    },
  );

  onAdmin(
    "DELETE /provider-configs/{id} deleteProviderConfig",
    { ok: [S.BootstrapPayloadSchema, "Replacement bootstrap"], errors: [404, 409] },
    (c) => {
      const userId = c.get("user").id;
      const id = c.req.param("id");
      requireProviderConfig(id);
      assertNoActiveRun(readActiveRunLeaseForProviderConfig(id));
      const deletedModelIds = new Set(
        db
          .select({ id: modelRefs.id })
          .from(modelRefs)
          .where(eq(modelRefs.providerConfigId, id))
          .all()
          .map((m) => m.id),
      );
      if (
        deletedModelIds.size > 0 &&
        access
          .readAffectedModelUserIds(deletedModelIds)
          .some((uid) => !access.readFallbackModelForUser(uid, deletedModelIds))
      )
        throw new HttpError(
          "Every affected user needs another visible model before deleting this provider.",
          409,
        );

      db.transaction(() => {
        if (deletedModelIds.size > 0) access.reassignModelReferences(deletedModelIds);
        db.delete(modelRefs).where(eq(modelRefs.providerConfigId, id)).run();
        db.delete(providerConfigs).where(eq(providerConfigs.id, id)).run();
      });
      return readBootstrapPayload(userId);
    },
  );

  return route;
}

const readProviderConfig = (id: string) =>
  db.select().from(providerConfigs).where(eq(providerConfigs.id, id)).get();

function requireProviderConfig(id: string) {
  const cfg = readProviderConfig(id);
  if (!cfg) throw new HttpError("Provider config not found.", 404);
  return cfg;
}
