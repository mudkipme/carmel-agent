import { z } from "zod";
import { HttpError } from "../errors.ts";
import { createRouter, mount } from "../openapi/routes.ts";
import * as S from "../openapi/schemas.ts";
import { ImProviderError } from "./platform.ts";
import * as svc from "./service.ts";

const scope = (c: { get(k: "user"): { id: string }; req: { param(k: "agentId"): string } }) =>
  [c.get("user").id, c.req.param("agentId")] as const;
const noStore = <T>(c: { header(k: string, v: string): void }, value: T) => (
  c.header("Cache-Control", "no-store"),
  value
);

export function createImIntegrationRoutes() {
  const route = createRouter();
  route.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: error.message }, error.status)
      : c.json(
          {
            error:
              error instanceof ImProviderError
                ? error.message
                : "Cannot configure the messaging integration. Check the supplied credentials and try again.",
          },
          400,
        ),
  );
  const on = mount(route, "Integrations", { errors: [400, 404, 409], okDesc: "Success" });

  on(
    "GET /agents/{agentId}/integrations listImIntegrations",
    { ok: z.array(S.ImIntegrationSchema) },
    (c) => svc.listImIntegrations(...scope(c)),
  );
  on(
    "GET /agents/{agentId}/integrations/setups listImSetups",
    { ok: z.array(S.ImSetupSchema) },
    (c) => noStore(c, svc.listImSetups(...scope(c))),
  );
  on(
    "GET /agents/{agentId}/integrations/deliveries listImDeliveries",
    { ok: z.array(S.ImDeliverySchema) },
    (c) => svc.listImDeliveries(...scope(c)),
  );
  on(
    "POST /agents/{agentId}/integrations/connect connectIm",
    { body: S.ImConnectRequestSchema, ok: S.ImSetupSchema },
    (c) => {
      const { platform, ...credential } = c.req.valid("json");
      return noStore(c, svc.beginImConnect(...scope(c), platform, credential));
    },
  );
  on(
    "POST /agents/{agentId}/integrations/qr beginImQr",
    { body: S.ImQrBeginRequestSchema, ok: S.ImSetupSchema },
    (c) => noStore(c, svc.beginImQr(...scope(c), c.req.valid("json").platform)),
  );
  on(
    "GET /agents/{agentId}/integrations/setup/{setupId} getImSetup",
    { ok: S.ImSetupSchema },
    (c) => noStore(c, svc.serializeImSetup(svc.ownedSetup(...scope(c), c.req.param("setupId")))),
  );
  on("DELETE /agents/{agentId}/integrations/setup/{setupId} cancelImSetup", { ok: true }, (c) => {
    const row = svc.ownedSetup(...scope(c), c.req.param("setupId"));
    if (["authorizing", "pairing"].includes(row.status)) svc.finishSetup(row.id, "cancelled");
  });
  on(
    "PATCH /agents/{agentId}/integrations/{integrationId} updateIm",
    { body: S.ImSettingsRequestSchema, ok: true },
    (c) => {
      svc.updateImIntegration(...scope(c), c.req.param("integrationId"), c.req.valid("json"));
    },
  );
  on("DELETE /agents/{agentId}/integrations/{integrationId} disconnectIm", { ok: true }, (c) => {
    svc.deleteImIntegration(...scope(c), c.req.param("integrationId"));
  });
  return route;
}
