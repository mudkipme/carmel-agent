import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Hono } from "hono";
import { requireAuth, type AuthVariables } from "../auth.ts";
import { initialize, seed, sqlite } from "../db/index.ts";
import { readUsableModelRef } from "../services/agent-access.ts";
import { readBootstrapPayload } from "../services/bootstrap.ts";
import { createModelRoutes } from "./models.ts";
import { createProviderConfigRoutes } from "./provider-configs.ts";

initialize();
const app = new Hono<{ Variables: AuthVariables }>();
app.use("/api/*", requireAuth);
app.route("/api", createProviderConfigRoutes());
app.route("/api", createModelRoutes());

beforeEach(() => {
  sqlite.exec("SAVEPOINT desktop");
});
afterEach(() => {
  delete process.env.CARMEL_DESKTOP;
  sqlite.exec("ROLLBACK TO desktop; RELEASE desktop");
});

const bootstrap = () => readBootstrapPayload("user_self");
const put = (path: string, body: object) =>
  app.request(`/api/${path}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const model = { label: "Local model", provider: "ollama", modelId: "local" };

async function configureModel() {
  assert.equal(
    (await put("provider-configs/local", { label: "Local", provider: "ollama" })).status,
    200,
  );
  assert.deepEqual(bootstrap().modelRefs, []);
  assert.equal((await put("models/chosen", { ...model, providerConfigId: "local" })).status, 200);
}

test("a local desktop agent waits for a provider and a model", async () => {
  process.env.CARMEL_DESKTOP = "1";
  seed();
  const initial = bootstrap();
  assert.deepEqual(initial.providerConfigs, []);
  assert.deepEqual(initial.modelRefs, []);
  assert.deepEqual(initial.agents, []);
  assert.deepEqual(initial.sessions, []);
  assert.equal((await put("models/chosen", model)).status, 404);
  await configureModel();
  seed();
  assert.deepEqual(
    bootstrap().agents.map((a) => a.defaultModelRefId),
    ["chosen"],
  );
});

test("an old desktop placeholder is unusable until the first model replaces it", async () => {
  seed();
  sqlite.exec("UPDATE sessions SET title='Saved conversation'");
  process.env.CARMEL_DESKTOP = "1";
  assert.deepEqual(bootstrap().providerConfigs, []);
  assert.equal(readUsableModelRef("user_self", "model_default"), undefined);
  await configureModel();
  const saved = bootstrap();
  assert.deepEqual(
    saved.providerConfigs.map((p) => p.id),
    ["local"],
  );
  assert.deepEqual(
    saved.modelRefs.map((m) => m.id),
    ["chosen"],
  );
  assert.equal(saved.agents[0]?.defaultModelRefId, "chosen");
  assert.equal(saved.sessions[0]?.title, "Saved conversation");
  assert.equal(saved.sessions[0]?.modelRefId, "chosen");
  assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
});

test("desktop keeps a provider the user configured", () => {
  seed();
  sqlite.exec("UPDATE provider_configs SET label='Mine', updated_at=created_at+1");
  process.env.CARMEL_DESKTOP = "1";
  assert.equal(bootstrap().providerConfigs[0]?.label, "Mine");
  assert.equal(readUsableModelRef("user_self", "model_default")?.id, "model_default");
});
