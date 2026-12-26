import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Two apps would run two servers on the same data. Returns false after asking
 * an app that is already open to show itself. macOS does this for app bundles.
 */
export async function claimSingleInstance(dataDir: string, onSecondInstance: () => void) {
  if (process.platform === "darwin") return true;
  const name = `carmel-agent-${createHash("sha256").update(dataDir).digest("hex").slice(0, 16)}`;
  const address =
    process.platform === "win32"
      ? `\\\\.\\pipe\\${name}`
      : join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), `${name}.sock`);
  const alreadyOpen = await new Promise<boolean>((resolve) => {
    const socket = connect(address, () => {
      socket.end();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
  if (alreadyOpen) return false;
  if (process.platform !== "win32") rmSync(address, { force: true });
  createServer((socket) => {
    socket.on("error", () => {});
    socket.end();
    onSecondInstance();
  })
    .on("error", (error) => console.warn("Unable to detect a second app:", error))
    .listen(address)
    .unref();
  return true;
}
