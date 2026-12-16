import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.ts";
import { initialize } from "./db/index.ts";

initialize();

test("responses carry the CSP and content-type-options security headers", async () => {
  const res = await createApp().request("/api/health");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  // CORP is intentionally disabled so the cross-origin web client is not blocked.
  assert.equal(res.headers.get("cross-origin-resource-policy"), null);
});

test("the generated view frame is public, opaque, and cut off from the network", async () => {
  const res = await createApp().request("/api/public/ui-frame");
  assert.equal(res.status, 200);
  const policy = (res.headers.get("content-security-policy") ?? "").split("; ");
  for (const directive of [
    "sandbox allow-scripts allow-forms",
    "default-src 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ])
    assert.ok(policy.includes(directive), directive);
  assert.equal(
    policy.some((directive) => /https?:|\*|'self'/.test(directive.replace(/^frame-anc.*/, ""))),
    false,
  );
});

test("cross-origin mutating requests are rejected", async () => {
  const res = await createApp().request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.test" },
    body: JSON.stringify({ username: "x", password: "y" }),
  });
  assert.equal(res.status, 403);
});

test("same-origin and configured-origin mutating requests are allowed through", async () => {
  // No Origin header (same-origin / non-browser) is allowed; the request reaches
  // the handler and fails auth instead of being blocked as cross-origin.
  const res = await createApp().request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "missing", password: "missing" }),
  });
  assert.equal(res.status, 401);
});

test("OpenAI preflights allow browser SDK headers without cookie authentication", async () => {
  const app = createApp();
  const headers = ["authorization", "content-type", "x-session-id", "x-stainless-lang"];
  for (const baseUrl of ["/api/v1", "/v1"]) {
    for (const [path, method] of [
      ["/models", "GET"],
      ["/chat/completions", "POST"],
    ] as const) {
      const res = await app.request(`${baseUrl}${path}`, {
        method: "OPTIONS",
        headers: {
          origin: "https://client.test",
          "access-control-request-method": method,
          "access-control-request-headers": headers.join(", "),
        },
      });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      assert.equal(res.headers.get("access-control-allow-credentials"), null);
      assert.ok(res.headers.get("access-control-allow-methods")?.split(",").includes(method));
      assert.deepEqual(res.headers.get("access-control-allow-headers")?.split(","), headers);
    }
  }
});
