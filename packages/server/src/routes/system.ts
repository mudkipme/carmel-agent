import { createRouter, mount } from "../openapi/routes.ts";
import { BootstrapPayloadSchema } from "../openapi/schemas.ts";
import { readBootstrapPayload } from "../services/bootstrap.ts";

export function createSystemRoutes() {
  const route = createRouter();
  const on = mount(route, "Bootstrap");
  on("GET /health health", { ok: true }, () => {});
  on(
    "GET /bootstrap getBootstrap",
    { ok: [BootstrapPayloadSchema, "Bootstrap state"], errors: [401] },
    (c) => readBootstrapPayload(c.get("user").id),
  );
  return route;
}
