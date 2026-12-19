/** Opt-in real Chromium test. Creates and deletes only its own agent/container and temp files. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const image = process.env.CARMEL_BROWSER_TEST_IMAGE;
if (!image) throw new Error("Set CARMEL_BROWSER_TEST_IMAGE to a locally built runner image.");
const directory = await mkdtemp(join(tmpdir(), "carmel-browser-sandbox-"));
Object.assign(process.env, {
  DATABASE_URL: ":memory:",
  CARMEL_AGENT_DATA_DIR: directory,
  CARMEL_BASH_IMAGE: image,
  CARMEL_BASH_GPU: "",
  CARMEL_BASH_MEMORY_MB: "1024",
  CARMEL_HOST_DATA_DIR: directory,
  CARMEL_HOST_UID: process.env.CARMEL_HOST_UID ?? String(process.getuid!()),
  CARMEL_HOST_GID: process.env.CARMEL_HOST_GID ?? String(process.getgid!()),
});
const { eq } = await import("drizzle-orm");
const { initialize } = await import("../src/db/index.ts");
const { agents, environments } = await import("../src/db/schema.ts");
const { byId, updateRows } = await import("../src/services/db-helpers.ts");
const { agentEnvironmentId, createSession, setAgentWorkingDir } =
  await import("../src/test-support.ts");
const {
  ensureEnvironmentContainer,
  killEnvironmentContainer,
  discardEnvironmentContainer,
  shutdownContainerManager,
} = await import("../src/runtime/sandbox/container-manager.ts");
const { attachExecStdio, execInContainer, createStreamDemuxer } =
  await import("../src/runtime/sandbox/runtime-client.ts");
const { connectBrowser } = await import("../src/runtime/sandbox/browser-sessions.ts");
const { sandboxEnv } = await import("../src/runtime/sandbox/bash-operations.ts");

initialize();
const fixture = createSession();
updateRows(
  agents,
  { permissions: { read: true, write: true, edit: true, bash: true, network: false } },
  eq(agents.id, fixture.agentId),
);
const environmentId = agentEnvironmentId(fixture.agentId);
setAgentWorkingDir(fixture.agentId, directory);
const environment = byId(environments, environmentId)!;
let bridge: Awaited<ReturnType<typeof connectBrowser>> | undefined;
let webServer: Awaited<ReturnType<typeof attachExecStdio>> | undefined;
const page = `<!doctype html><title>Browser sign-in fixture</title><style>body{font:20px sans-serif}input,button{position:absolute;left:32px;width:300px;height:44px}input{top:80px}button{top:160px}textarea{position:absolute;left:400px;top:80px}</style><h1>Sign in</h1><textarea aria-label="Clipboard fixture" onpaste="window.receivedPaste=true"></textarea><input aria-label="Account"><button onclick="document.cookie='signed_in=yes;path=/;max-age=3600';document.body.innerHTML='<h1>Signed in as '+document.querySelector('input').value+'</h1>'">Sign in</button>`;

async function waitUntil(check: () => boolean, timeoutMs: number, onTimeout: () => string) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(onTimeout());
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

try {
  let container = await ensureEnvironmentContainer(environment);
  const runInContainer = async (cmd: string[], timeoutMs = 35_000) => {
    let stdout = "",
      stderr = "";
    const result = await execInContainer(
      container,
      { cmd, workingDir: directory, env: sandboxEnv() },
      {
        onStdout: (chunk) => void (stdout += chunk),
        onStderr: (chunk) => void (stderr += chunk),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    assert.equal(result.exitCode, 0, stderr || stdout);
    return stdout;
  };
  const cli = async (...args: string[]) => {
    const response = JSON.parse(
      await runInContainer([
        "/usr/local/bin/agent-browser",
        "--session",
        "carmel",
        "--json",
        ...args,
      ]),
    );
    assert.equal(response.success, true, response.error);
    return response.data;
  };
  const startWebServer = async () => {
    webServer = await attachExecStdio(container, {
      cmd: [
        "node",
        "-e",
        `const http=require('node:http');http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end(${JSON.stringify(page)})}).listen(8123,'127.0.0.1',()=>console.log('ready'));process.stdin.resume();process.stdin.on('end',()=>process.exit(0));`,
      ],
      workingDir: directory,
      env: sandboxEnv(),
    });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Fixture server did not start")), 10_000);
      webServer!.socket.on(
        "data",
        createStreamDemuxer((stream, chunk) => {
          if (stream === 1 && chunk.toString().includes("ready")) {
            clearTimeout(timeout);
            resolve();
          }
        }),
      );
    });
  };
  await startWebServer();
  await cli("open", "http://127.0.0.1:8123");

  const messages: Array<{ type: string; [key: string]: unknown }> = [];
  const open = async () => {
    bridge = await connectBrowser(
      environment,
      (message) => {
        messages.push(message);
        if (message.type === "frame") bridge?.send({ type: "ack", seq: message.seq });
      },
      () => {},
    );
    await waitUntil(
      () => {
        const error = messages.find((m) => m.type === "error");
        if (error) throw new Error(String(error.message));
        return messages.some((m) => m.type === "frame");
      },
      40_000,
      () => `No browser frame: ${JSON.stringify(messages)}`,
    );
  };
  const resetBridge = () => {
    bridge?.close();
    bridge = undefined;
    messages.length = 0;
  };
  const click = (x: number, y: number) => {
    for (const eventType of ["mousePressed", "mouseReleased"] as const)
      bridge!.send({ type: "input_mouse", eventType, x, y, button: "left", clickCount: 1 });
  };
  const clipboard = async (operation: "copy" | "paste", text?: string) => {
    const requestId = randomUUID();
    bridge!.send({
      type: "clipboard",
      requestId,
      operation,
      ...(text !== undefined ? { text } : {}),
    });
    const findResult = () =>
      messages.find((m) => m.type === "clipboard_result" && m.requestId === requestId);
    await waitUntil(
      () => Boolean(findResult()),
      40_000,
      () => "Clipboard response did not arrive.",
    );
    const result = findResult()!;
    assert.equal(result.error, undefined, String(result.error));
    return result.text;
  };

  await open();
  const clipboardText = "First line 🌍\n第二行\n'quoted' \\ text";
  const permissionQuery =
    'Promise.all(["clipboard-read","clipboard-write"].map(async name => (await navigator.permissions.query({name})).state))';
  const originalPermissions = (await cli("eval", permissionQuery)).result;
  await cli("focus", "textarea");
  await clipboard("paste", clipboardText);
  assert.equal((await cli("get", "value", "textarea")).value, clipboardText);
  assert.equal((await cli("eval", "window.receivedPaste")).result, true, "uses a real paste event");
  await cli("eval", "document.querySelector('textarea').select()");
  assert.equal(await clipboard("copy"), clipboardText);
  assert.equal(
    await clipboard("copy"),
    clipboardText,
    "permissions are restored after every transfer",
  );
  await cli("eval", "document.querySelector('textarea').setSelectionRange(0,0)");
  assert.equal(await clipboard("copy"), "", "no previous clipboard contents without a selection");
  assert.deepEqual(
    (await cli("eval", permissionQuery)).result,
    originalPermissions,
    "clipboard transfers restore the site's prior permissions",
  );
  console.log(
    "PASS: clipboard paste fires page handlers; copying preserves multiline Unicode text and clears stale clipboard contents.",
  );

  click(70, 100);
  bridge!.send({ type: "input_keyboard", eventType: "char", text: "human@example.test" });
  click(70, 180);
  try {
    await cli("wait", "--text", "Signed in as human@example.test");
  } catch (error) {
    console.log("Browser diagnostic:", JSON.stringify(await cli("snapshot")));
    throw error;
  }
  assert.match(JSON.stringify(await cli("snapshot")), /Signed in as human@example.test/);
  // Change a visible pixel after sign-in and require a new image over the existing
  // connection. A first frame alone would miss a stalled screencast.
  const previousFrame = messages.findLast((m) => m.type === "frame");
  await cli("eval", "document.body.style.background = 'rgb(150, 210, 255)'");
  await waitUntil(
    () =>
      messages.some(
        (m) =>
          m.type === "frame" &&
          Number(m.seq) > Number(previousFrame?.seq) &&
          m.data !== previousFrame?.data,
      ),
    10_000,
    () => "The browser preview stopped updating after sign-in.",
  );
  resetBridge();
  await open();
  assert.match(JSON.stringify(await cli("get", "text", "body")), /Signed in as human@example.test/);
  assert.match(JSON.stringify(await cli("cookies")), /signed_in/);
  console.log(
    "PASS: Chromium streams through the sandbox bridge, remote click/text sign-in works, reconnect keeps the page and cookies.",
  );

  resetBridge();
  await cli("close"); // Flush persistent cookies before simulating leftover process locks.
  await runInContainer(
    [
      "node",
      "-e",
      "const fs=require('node:fs');const p='/home/agent/.agent-browser/profile/';for(const [name,target] of [['SingletonLock','previous-container-63'],['SingletonCookie','12345'],['SingletonSocket','/tmp/old-browser/SingletonSocket']]){try{fs.unlinkSync(p+name)}catch(e){if(e.code!=='ENOENT')throw e}fs.symlinkSync(target,p+name)}",
    ],
    10_000,
  );
  await killEnvironmentContainer(environment.id);
  container = await ensureEnvironmentContainer(environment);
  await startWebServer();
  await cli("open", "http://127.0.0.1:8123");
  await open();
  assert.match(JSON.stringify(await cli("cookies")), /signed_in/);
  console.log(
    "PASS: A replacement sandbox recovers stale Chromium locks, streams again, and retains saved cookies.",
  );
} finally {
  bridge?.close();
  webServer?.socket.end();
  webServer?.socket.destroy();
  await discardEnvironmentContainer(environment);
  await shutdownContainerManager();
  await rm(directory, { recursive: true, force: true });
}
