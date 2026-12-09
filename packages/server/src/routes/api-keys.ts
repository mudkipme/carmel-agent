import { z } from "zod";
import { createRouter, mount } from "../openapi/routes.ts";
import {
  ApiKeyCreatedSchema,
  ApiKeyCreateRequestSchema,
  ApiKeySchema,
} from "../openapi/schemas.ts";
import { HttpError } from "../errors.ts";
import { createApiKey, deleteApiKey, readApiKeys } from "../services/api-keys.ts";

export function createApiKeyRoutes() {
  const route = createRouter();
  const on = mount(route, "Users");

  on(
    "GET /api-keys listApiKeys",
    {
      description: "Keys for the OpenAI-compatible /v1 API. Never includes the key itself.",
      ok: [z.array(ApiKeySchema), "API keys"],
    },
    (c) => readApiKeys(c.get("user").id),
  );
  on(
    "POST /api-keys createApiKey",
    {
      description: "The only response that carries the key; it cannot be read back later.",
      body: ApiKeyCreateRequestSchema,
      status: 201,
      ok: [ApiKeyCreatedSchema, "Created key"],
      errors: [400],
    },
    (c) => createApiKey(c.get("user").id, c.req.valid("json").name),
  );
  on("DELETE /api-keys/{id} deleteApiKey", { ok: true, errors: [404] }, (c) => {
    if (!deleteApiKey(c.get("user").id, c.req.param("id")))
      throw new HttpError("API key not found.", 404);
  });

  return route;
}
