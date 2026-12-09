import { z } from "zod";
import { createRouter, mount } from "../openapi/routes.ts";
import { EnvironmentRequestSchema, EnvironmentSchema } from "../openapi/schemas.ts";
import { HttpError } from "../errors.ts";
import { readActiveRunLeaseForEnvironment } from "../services/active-run-lease.ts";
import * as envs from "../services/environments.ts";
import { assertNoActiveRun } from "./active-run-conflict.ts";

export function createEnvironmentRoutes() {
  const route = createRouter();
  const on = mount(route, "Environments");

  on(
    "GET /environments listEnvironments",
    { ok: [z.array(EnvironmentSchema), "The caller's environments"] },
    (c) => envs.readOwnedEnvironments(c.get("user").id).map(envs.serializeEnvironment),
  );
  on(
    "POST /environments createEnvironment",
    { body: EnvironmentRequestSchema, ok: [EnvironmentSchema, "Environment"], errors: [403] },
    (c) => envs.serializeEnvironment(envs.writeEnvironment(c.get("user"), c.req.valid("json"))),
  );
  on(
    "PUT /environments/{id} updateEnvironment",
    {
      body: EnvironmentRequestSchema,
      ok: [EnvironmentSchema, "Environment"],
      errors: [403, 404, 409],
    },
    (c) => {
      const user = c.get("user");
      const current = envs.readOwnedEnvironment(user.id, c.req.param("id"));
      if (!current) throw new HttpError("Environment not found.", 404);
      assertNoActiveRun(readActiveRunLeaseForEnvironment(current.id));
      const environment = envs.writeEnvironment(user, c.req.valid("json"), current);
      envs.closeEnvironmentSessions(environment.id, "The environment settings changed.");
      return envs.serializeEnvironment(environment);
    },
  );
  on("DELETE /environments/{id} deleteEnvironment", { ok: true, errors: [404, 409] }, async (c) => {
    const environment = envs.readOwnedEnvironment(c.get("user").id, c.req.param("id"));
    if (!environment) throw new HttpError("Environment not found.", 404);
    await envs.deleteEnvironment(environment);
  });

  return route;
}
