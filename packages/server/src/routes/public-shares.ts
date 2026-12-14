import * as S from "../openapi/schemas.ts";
import { createRouter, image, mount } from "../openapi/routes.ts";
import { HttpError } from "../errors.ts";
import { readSharedConversation, sharedImageResponse } from "../services/session-shares.ts";

const notFound = "This shared conversation is unavailable.";

export function createPublicShareRoutes() {
  const route = createRouter();
  const on = mount(route, "Public shares");

  on(
    "GET /public/shares/{token} getSharedConversation",
    {
      security: [],
      description: "A conversation its owner shared, readable without signing in.",
      ok: [S.SharedConversationSchema, "Shared conversation"],
      errors: [404],
    },
    (c) => {
      const conversation = readSharedConversation(c.req.param("token"));
      if (!conversation) throw new HttpError(notFound, 404);
      c.header("x-robots-tag", "noindex");
      return conversation;
    },
  );
  on(
    "GET /public/shares/{token}/images/{index} getSharedConversationImage",
    { security: [], responses: { 200: image }, errors: [404] },
    async (c) =>
      (await sharedImageResponse(c.req.param("token"), Number(c.req.param("index")))) ??
      c.json({ error: "Image not found." }, 404),
  );
  return route;
}
