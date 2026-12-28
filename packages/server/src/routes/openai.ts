import { createHash, randomUUID } from "node:crypto";
import type { AssistantMessageEvent, Context as PiContext } from "@earendil-works/pi-ai";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AuthVariables } from "../auth.ts";
import { errorMessage } from "../errors.ts";
import { providerRequestTimeoutMs } from "../runtime/run-limits.ts";
import { authenticateApiKey } from "../services/api-keys.ts";
import { readVisibleModelRefs, type ModelRefRecord } from "../services/agent-access.ts";
import { NO_PROVIDER_AUTH_MESSAGE, resolveModelContext } from "../services/model-context.ts";
import * as compat from "../services/openai-compat.ts";

type OpenAIContext = Context<{ Variables: AuthVariables }>;
type PublicModel = { publicId: string; modelRef: ModelRefRecord };

export function createOpenAIRoutes() {
  const route = new Hono<{ Variables: AuthVariables }>();
  route.use("*", cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"] }));
  route.use("*", async (c, next) => {
    const key = c.req
      .header("authorization")
      ?.match(/^Bearer\s+(.+)$/i)?.[1]
      ?.trim();
    const auth = authenticateApiKey(key);
    if (!auth)
      return errJson(c, "Invalid API key.", 401, "invalid_request_error", "invalid_api_key");
    if (!auth.access.scopes.includes("models:use"))
      return errJson(c, "Key has no model access.", 403);
    c.set("user", auth.user);
    await next();
  });

  route.get("/models", (c) =>
    c.json({ object: "list", data: publicModels(c.get("user").id).map(formatModel) }),
  );
  route.get("/models/:model{.+}", (c) => {
    const match = resolvePublicModel(c.get("user").id, c.req.param("model"));
    return match ? c.json(formatModel(match)) : modelNotFound(c, c.req.param("model"));
  });

  route.post("/chat/completions", async (c) => {
    const parsed = compat.chatCompletionRequestSchema.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
      return errJson(c, `${where}${issue?.message ?? "Invalid request body."}`, 400);
    }
    const request = parsed.data;
    const userId = c.get("user").id;
    const match = resolvePublicModel(userId, request.model);
    if (!match) return modelNotFound(c, request.model);
    const resolved = await resolveModelContext(userId, match.modelRef.id);
    if (!resolved.ok)
      return resolved.reason === "no_auth"
        ? errJson(
            c,
            NO_PROVIDER_AUTH_MESSAGE,
            400,
            "invalid_request_error",
            "provider_auth_missing",
          )
        : modelNotFound(c, request.model);
    const { model, modelRuntime } = resolved.value;

    let context: PiContext;
    let options: ReturnType<typeof compat.toPiStreamOptions>;
    try {
      context = compat.toPiContext(request);
      options = compat.toPiStreamOptions(request, model);
    } catch (err) {
      if (err instanceof compat.OpenAICompatError)
        return errJson(c, err.message, err.status, "invalid_request_error", err.code);
      throw err;
    }

    const abort = new AbortController();
    c.req.raw.signal.addEventListener("abort", () => abort.abort(), { once: true });
    let events: AsyncIterator<AssistantMessageEvent>;
    try {
      events = modelRuntime
        .streamSimple(model, context, {
          ...options,
          signal: abort.signal,
          sessionId: conversationId(c, userId, match.modelRef.id, context),
          timeoutMs: providerRequestTimeoutMs(),
          maxRetries: 2,
          maxRetryDelayMs: 60_000,
        })
        [Symbol.asyncIterator]();
    } catch (err) {
      return upstreamError(c, errorMessage(err));
    }

    const first = await events.next();
    if (first.done) return upstreamError(c, "The provider returned no response.");
    if (first.value.type === "error")
      return upstreamError(c, first.value.error.errorMessage ?? "Provider request failed.");

    const envelope = {
      id: `chatcmpl-${randomUUID().replaceAll("-", "")}`,
      created: Math.floor(Date.now() / 1000),
      model: request.model,
    };

    if (!request.stream) {
      let event: AssistantMessageEvent = first.value;
      while (event.type !== "done" && event.type !== "error") {
        const next = await events.next();
        if (next.done) break;
        event = next.value;
      }
      if (event.type === "error")
        return upstreamError(c, event.error.errorMessage ?? "Provider request failed.");
      if (event.type !== "done")
        return upstreamError(c, "The provider stream ended without a result.");
      return c.json(compat.toChatCompletion(envelope, event.message));
    }

    const translate = compat.createChunkTranslator(
      envelope,
      request.stream_options?.include_usage === true,
    );
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => abort.abort());
      let result: IteratorResult<AssistantMessageEvent> = first;
      while (!result.done) {
        const event = result.value;
        if (event.type === "error") {
          if (event.reason !== "aborted")
            await stream.writeSSE({
              data: JSON.stringify(
                compat.toOpenAIError(event.error.errorMessage ?? "Provider request failed."),
              ),
            });
          return;
        }
        for (const chunk of translate(event))
          await stream.writeSSE({ data: JSON.stringify(chunk) });
        if (event.type === "done") break;
        result = await events.next();
      }
      await stream.writeSSE({ data: "[DONE]" });
    });
  });

  return route;
}

const formatModel = ({ publicId, modelRef }: PublicModel) => ({
  id: publicId,
  object: "model",
  created: Math.floor(modelRef.createdAt / 1000),
  owned_by: modelRef.provider,
});

function publicModels(userId: string): PublicModel[] {
  const modelRefs = readVisibleModelRefs(userId);
  const counts = new Map<string, number>();
  for (const m of modelRefs)
    counts.set(`${m.provider}/${m.modelId}`, (counts.get(`${m.provider}/${m.modelId}`) ?? 0) + 1);
  return modelRefs.map((m) => {
    const slug = `${m.provider}/${m.modelId}`;
    return { publicId: counts.get(slug) === 1 ? slug : m.id, modelRef: m };
  });
}

function resolvePublicModel(userId: string, requested: string) {
  const models = publicModels(userId);
  return (
    models.find((m) => m.publicId === requested) ?? models.find((m) => m.modelRef.id === requested)
  );
}

function conversationId(c: OpenAIContext, userId: string, modelRefId: string, context: PiContext) {
  const explicit = c.req.header("x-session-id")?.trim();
  const firstUser = context.messages.find((m) => m.role === "user");
  const h = createHash("sha256")
    .update(
      JSON.stringify([
        userId,
        modelRefId,
        explicit ?? null,
        explicit ? null : (context.systemPrompt ?? ""),
        explicit ? null : (firstUser?.content ?? ""),
      ]),
    )
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const errJson = (
  c: OpenAIContext,
  msg: string,
  status: ContentfulStatusCode,
  type = "invalid_request_error",
  code?: string,
) => c.json(compat.toOpenAIError(msg, type, code), status);
const modelNotFound = (c: OpenAIContext, model: string) =>
  errJson(
    c,
    `The model '${model}' does not exist or you do not have access to it.`,
    404,
    "invalid_request_error",
    "model_not_found",
  );
const upstreamError = (c: OpenAIContext, msg: string) =>
  errJson(c, msg, 502, "api_error", "upstream_error");
