// Starts the bundled server the way the app does, without a container runtime,
// and checks that it answers and stops cleanly. Pass the `server` folder of a
// built app to check that instead of `dist-server`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalServer } from "../src/main/local-server.ts";
import type { ApiEvent } from "../src/shared/api-protocol.ts";

const programDir = process.argv[2] ?? join(import.meta.dirname, "..", "dist-server");
const suffix = process.platform === "win32" ? ".exe" : "";
const dir = mkdtempSync(join(tmpdir(), "carmel-desktop-check-"));

for (const tool of ["rg", "fd"])
  execFileSync(join(programDir, "bin", tool + suffix), ["--version"], { stdio: "inherit" });

const events: ApiEvent[] = [];
const server = new LocalServer({
  environment: { id: "desktop-check", kind: "local", name: "Check", variables: "" },
  programDir,
  dir,
  onApiEvent: (event) => events.push(event),
  onFailure: (error) => {
    throw error;
  },
});

async function receive<Type extends ApiEvent["type"]>(id: string, type: Type) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const event = events.find((e) => e.id === id && e.type === type);
    if (event) return event as Extract<ApiEvent, { type: Type }>;
    assert.ok(Date.now() < deadline, `No "${type}" for ${id}: ${JSON.stringify(events)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

try {
  await server.start(undefined, new AbortController().signal);

  server.handle({ type: "request", id: "users", method: "GET", path: "/api/users", headers: {} });
  assert.equal((await receive("users", "response")).status, 200);
  await receive("users", "end");

  server.handle({ type: "open", id: "updates", path: "/api/updates" });
  assert.equal(JSON.parse((await receive("updates", "message")).data).type, "ready");

  const stopping = Date.now();
  await server.stop();
  assert.ok(Date.now() - stopping < 15_000, "The server had to be killed.");
  console.log("The bundled server starts, answers and stops.");
} catch (error) {
  console.error(readFileSync(join(dir, "server.log"), "utf8"));
  throw error;
} finally {
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
}
