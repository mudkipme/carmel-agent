import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireAuth, type AuthVariables } from "./auth.ts";
import { HttpError } from "./errors.ts";
import { serveGenerativeUiFrame } from "./generative-ui/index.ts";
import { createApiRoutes } from "./routes/index.ts";
import { createOpenAIRoutes } from "./routes/openai.ts";
import { allowedCorsOrigin, rejectCrossOriginMutations, requestHost } from "./security.ts";
import { isValidationError, validationErrorMessage } from "./validation.ts";

export function createApp() {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
    if (isValidationError(error)) return c.json({ error: validationErrorMessage(error) }, 400);
    if (error instanceof HTTPException && error.status < 500)
      return c.json({ error: error.message || "Request failed." }, error.status);
    console.error(error);
    return c.json({ error: "Internal server error." }, 500);
  });

  app.use("*", compress({ encoding: "gzip", threshold: 1024 }));
  // Registered ahead of the app's own security headers because it carries a stricter policy.
  app.get("/api/public/ui-frame", serveGenerativeUiFrame);
  app.use(
    "*",
    secureHeaders({
      strictTransportSecurity: false,
      crossOriginResourcePolicy: false,
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'self'"],
        // Also stops a generated view from navigating its frame to another site.
        frameSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:", "https:"],
        fontSrc: ["'self'", "data:"],
        workerSrc: ["'self'"],
        connectSrc: ["'self'"],
      },
    }),
  );

  const openai = createOpenAIRoutes();
  app.route("/api/v1", openai);
  app.route("/v1", openai);

  app.use(
    "/api/*",
    cors({
      origin: (origin, c) => allowedCorsOrigin(origin, requestHost(c)),
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      credentials: true,
    }),
  );
  app.use("/api/*", rejectCrossOriginMutations);
  app.use("/api/*", requireAuth);
  app.route("/api", createApiRoutes());

  const clientDistDir =
    process.env.CLIENT_DIST_DIR ?? fileURLToPath(new URL("../../client/dist/", import.meta.url));
  if (existsSync(clientDistDir)) {
    app.use("*", serveStatic({ root: clientDistDir }));
    app.get("*", async (c) => {
      if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/v1/")) return c.notFound();
      if (c.req.path.startsWith("/share/")) c.header("x-robots-tag", "noindex");
      return c.html(await readFile(join(clientDistDir, "index.html"), "utf-8"));
    });
  }
  return app;
}
