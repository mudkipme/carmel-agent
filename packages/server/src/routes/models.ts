import { and, eq, isNull, ne } from "drizzle-orm";
import { createRouter, mount } from "../openapi/routes.ts";
import { BootstrapPayloadSchema, ModelRefSchema, ModelRequestSchema } from "../openapi/schemas.ts";
import { db } from "../db/index.ts";
import { modelRefs, providerConfigs } from "../db/schema.ts";
import { now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { thinkingLevelOverrides } from "../runtime/model.ts";
import { serializeModelRef } from "../serializers.ts";
import { readActiveRunLeaseForModels } from "../services/active-run-lease.ts";
import * as access from "../services/agent-access.ts";
import { readBootstrapPayload } from "../services/bootstrap.ts";
import { assertNoActiveRun } from "./active-run-conflict.ts";

export function createModelRoutes() {
  const route = createRouter();
  const on = mount(route, "Models", [404, 409]);

  on(
    "PUT /models/{id} upsertModel",
    { body: ModelRequestSchema, ok: [ModelRefSchema, "Model"] },
    (c) => {
      const userId = c.get("user").id;
      const modelId = c.req.param("id");
      const model = c.req.valid("json");
      const current = readModel(modelId);
      if (current && current.ownerUserId !== userId) throw new HttpError("Model not found.", 404);
      if (current) assertNoActiveRun(readActiveRunLeaseForModels([current.id]));
      if (
        model.providerConfigId &&
        !db
          .select({ id: providerConfigs.id })
          .from(providerConfigs)
          .where(eq(providerConfigs.id, model.providerConfigId))
          .get()
      )
        throw new HttpError("Provider config not found.", 404);

      const duplicate = db
        .select()
        .from(modelRefs)
        .where(
          and(
            ne(modelRefs.id, modelId),
            eq(modelRefs.modelId, model.modelId),
            model.providerConfigId
              ? eq(modelRefs.providerConfigId, model.providerConfigId)
              : and(eq(modelRefs.provider, model.provider), isNull(modelRefs.providerConfigId)),
          ),
        )
        .get();
      if (duplicate) {
        if (duplicate.ownerUserId === userId || duplicate.shared)
          return serializeModelRef(duplicate);
        throw new HttpError("That model is already configured by another user.", 409);
      }

      const ts = now();
      const fields = {
        label: model.label,
        ownerUserId: userId,
        shared: model.shared ?? false,
        provider: model.provider,
        providerConfigId: model.providerConfigId,
        modelId: model.modelId,
        api: model.api,
        baseUrl: model.baseUrl,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        reasoning: model.reasoning ?? false,
        input: model.input ?? ["text"],
        thinkingLevelMap: thinkingLevelOverrides(model),
        updatedAt: ts,
      };
      db.insert(modelRefs)
        .values({ ...model, ...fields, id: modelId, createdAt: ts })
        .onConflictDoUpdate({ target: modelRefs.id, set: fields })
        .run();
      return serializeModelRef(readModel(modelId)!);
    },
  );

  on(
    "DELETE /models/{id} deleteModel",
    { ok: [BootstrapPayloadSchema, "Replacement bootstrap"] },
    (c) => {
      const userId = c.get("user").id;
      const modelId = c.req.param("id");
      const model = readModel(modelId);
      if (!model || model.ownerUserId !== userId) throw new HttpError("Model not found.", 404);
      assertNoActiveRun(readActiveRunLeaseForModels([modelId]));
      const deleted = new Set([modelId]);
      if (
        access
          .readAffectedModelUserIds(deleted)
          .some((uid) => !access.readFallbackModelForUser(uid, deleted))
      )
        throw new HttpError(
          "Every affected user needs another visible model before deleting this model.",
          409,
        );
      db.transaction(() => {
        access.reassignModelReferences(deleted);
        db.delete(modelRefs).where(eq(modelRefs.id, modelId)).run();
      });
      return readBootstrapPayload(userId);
    },
  );

  return route;
}

const readModel = (id: string) => db.select().from(modelRefs).where(eq(modelRefs.id, id)).get();
