import { z } from "zod";
import { createRouter, mount, queryParam } from "../openapi/routes.ts";
import { AgentSecretRequestSchema, EnvironmentSecretSchema } from "../openapi/schemas.ts";
import * as secrets from "../services/environment-secrets.ts";

const agentParam = [queryParam("agent", { type: "string" }, { required: true })];

export function createEnvironmentSecretRoutes() {
  const route = createRouter();
  const on = mount(route, "Secrets", [403, 404]);

  on(
    "GET /environments/{environmentId}/secrets listEnvironmentSecrets",
    { ok: [z.array(EnvironmentSecretSchema), "Secret names"], errors: [403] },
    (c) => secrets.readEnvironmentSecrets(c.get("user").id, c.req.param("environmentId")),
  );

  on(
    "GET /environments/{environmentId}/secrets/import-env getEnvironmentWorkspaceDotEnvStatus",
    { q: agentParam, ok: [z.object({ available: z.boolean() }), "Workspace .env availability"] },
    (c) =>
      secrets.environmentWorkspaceDotEnvStatus(
        c.get("user").id,
        c.req.param("environmentId"),
        c.req.query("agent") ?? "",
      ),
  );

  on(
    "POST /environments/{environmentId}/secrets/import-env importEnvironmentWorkspaceDotEnv",
    {
      q: agentParam,
      ok: [
        z.object({
          imported: z.number().int(),
          skippedExisting: z.number().int(),
          skippedInvalid: z.number().int(),
        }),
        "Import counts without secret values",
      ],
    },
    (c) =>
      secrets.importEnvironmentWorkspaceDotEnv(
        c.get("user").id,
        c.req.param("environmentId"),
        c.req.query("agent") ?? "",
      ),
  );

  on(
    "PUT /environments/{environmentId}/secrets/{name} writeEnvironmentSecret",
    { body: AgentSecretRequestSchema, ok: [EnvironmentSecretSchema, "Secret"], errors: [400, 403] },
    (c) =>
      secrets.writeEnvironmentSecret(
        c.get("user").id,
        c.req.param("environmentId"),
        c.req.param("name"),
        c.req.valid("json").value,
      ),
  );

  on(
    "DELETE /environments/{environmentId}/secrets/{name} deleteEnvironmentSecret",
    { ok: true },
    (c) =>
      secrets.deleteEnvironmentSecret(
        c.get("user").id,
        c.req.param("environmentId"),
        c.req.param("name"),
      ),
  );

  return route;
}
