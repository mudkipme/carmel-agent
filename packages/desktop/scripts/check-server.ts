// Starts the bundled server the way the app does, without a container runtime,
// and checks that it answers and stops cleanly. Pass the `server` folder of a
// built app to check that instead of `dist-server`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const program = process.argv[2] ?? join(import.meta.dirname, "..", "dist-server");
const suffix = process.platform === "win32" ? ".exe" : "";
const port = process.env.PORT ?? "18797";
const dir = mkdtempSync(join(tmpdir(), "carmel-desktop-check-"));

for (const tool of ["rg", "fd"])
  execFileSync(join(program, "bin", tool + suffix), ["--version"], { stdio: "inherit" });

const server = spawn(
  join(program, `node${suffix}`),
  [join(program, "host.mjs"), join(program, "packages", "server", "dist", "index.js")],
  {
    cwd: dir,
    env: {
      ...process.env,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: port,
      CARMEL_DESKTOP: "1",
      CARMEL_AGENT_DATA_DIR: join(dir, "data"),
      CARMEL_SECRET_KEY: "disposable-check-encryption-key",
      CARMEL_INSTANCE_ID: "desktop-check",
      CARMEL_PODMAN_SOCKET: "none",
      PI_CODING_AGENT_DIR: join(dir, "pi"),
    },
    stdio: ["pipe", "inherit", "inherit"],
  },
);
const exited = new Promise<number | null>((resolve) => server.once("exit", resolve));
try {
  const deadline = Date.now() + 60_000;
  let status: Response | undefined;
  while (!status) {
    assert.equal(server.exitCode, null, "The server stopped.");
    assert.ok(Date.now() < deadline, "The server did not start in time.");
    status = await fetch(`http://127.0.0.1:${port}/api/auth/status`).catch(() => undefined);
    if (!status) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(((await status.json()) as { needsSetup: boolean }).needsSetup, true);
  assert.match(await (await fetch(`http://127.0.0.1:${port}/`)).text(), /<title>/);
  server.stdin.end();
  assert.equal(await exited, 0);
  console.log("The bundled server starts and stops.");
} finally {
  server.kill("SIGKILL");
  await exited;
  rmSync(dir, { recursive: true, force: true });
}
