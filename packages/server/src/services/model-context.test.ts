import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { OPENAI_COMPATIBLE_PROVIDER, type OpenAICompatibleApi } from "@carmel-agent/shared";
import { eq } from "drizzle-orm";
import { db, initialize } from "../db/index.ts";
import { modelRefs, providerConfigs } from "../db/schema.ts";
import { protectSecret } from "../security.ts";
import { createModelRef, createProviderConfig, createUser } from "../test-support.ts";
import { resolveModelContext } from "./model-context.ts";

initialize();

type EndpointRequest = { path: string; authorization?: string; body: { model?: string } };

async function withEndpoint(run: (baseUrl: string, requests: EndpointRequest[]) => Promise<void>) {
  const requests: EndpointRequest[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({
      path: req.url ?? "",
      authorization: req.headers.authorization,
      body: JSON.parse(raw || "{}"),
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (req.url?.endsWith("/chat/completions")) {
      res.write(
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    } else {
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests);
  } finally {
    server.close();
  }
}

function configureEndpoint(baseUrl: string, api: OpenAICompatibleApi, apiKey?: string) {
  const userId = createUser();
  const providerConfigId = createProviderConfig(userId);
  db.update(providerConfigs)
    .set({
      provider: OPENAI_COMPATIBLE_PROVIDER,
      baseUrl,
      api,
      apiKey: apiKey ? protectSecret(apiKey) : null,
    })
    .where(eq(providerConfigs.id, providerConfigId))
    .run();
  const modelRefId = createModelRef({ ownerUserId: userId, providerConfigId });
  db.update(modelRefs)
    .set({
      provider: OPENAI_COMPATIBLE_PROVIDER,
      modelId: "local-model",
      api: "openai-completions",
    })
    .where(eq(modelRefs.id, modelRefId))
    .run();
  return { userId, modelRefId };
}

test("OpenAI-compatible models call the configured endpoint with the stored key", async () => {
  await withEndpoint(async (baseUrl, requests) => {
    const { userId, modelRefId } = configureEndpoint(baseUrl, "openai-completions", "sk-stored");
    const resolved = await resolveModelContext(userId, modelRefId);
    assert.ok(resolved.ok);
    const { model, modelRuntime } = resolved.value;
    const message = await modelRuntime.completeSimple(model, {
      messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
    });
    assert.equal(message.stopReason, "stop", message.errorMessage);
    assert.equal(requests[0]?.path, "/v1/chat/completions");
    assert.equal(requests[0]?.authorization, "Bearer sk-stored");
    assert.equal(requests[0]?.body.model, "local-model");
  });
});

test("OpenAI-compatible models without a key use the provider's API", async () => {
  await withEndpoint(async (baseUrl, requests) => {
    const { userId, modelRefId } = configureEndpoint(baseUrl, "openai-responses");
    const resolved = await resolveModelContext(userId, modelRefId);
    assert.ok(resolved.ok);
    const { model, modelRuntime } = resolved.value;
    assert.equal(model.api, "openai-responses");
    await modelRuntime.completeSimple(model, {
      messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
    });
    assert.equal(requests[0]?.path, "/v1/responses");
  });
});
