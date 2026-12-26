import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ContainerCli, type ContainerInfo, type ContainerSpec } from "../main/container-cli.ts";
import { createRuntimeApi } from "./runtime-api.ts";

/**
 * Runs commands on this machine instead of in containers, so the server's own
 * runtime client can be tested against the API without a runtime.
 */
class HostCli extends ContainerCli {
  readonly created: ContainerSpec[] = [];
  private readonly containers = new Map<string, ContainerInfo>();

  constructor() {
    super("wslc", "/usr/bin/env");
  }

  override execArgs(_id: string, command: string[]) {
    return command;
  }

  override async create(spec: ContainerSpec) {
    this.created.push(spec);
    const id = `container-${this.created.length}`;
    this.containers.set(id, {
      id,
      createdAt: 1_700_000_000_000,
      running: false,
      labels: spec.labels,
    });
    return id;
  }

  override async start(id: string) {
    this.containers.get(id)!.running = true;
  }

  override async stop() {}

  override async remove(id: string) {
    return this.containers.delete(id);
  }

  override async inspect(id: string) {
    return this.containers.get(id);
  }

  override async list() {
    return [...this.containers.values()];
  }
}

const dir = mkdtempSync(join(tmpdir(), "carmel-runtime-api-"));
const socketPath = join(dir, "runtime.sock");
process.env.CARMEL_PODMAN_SOCKET = socketPath;
const runtime = await import("../../../server/src/runtime/sandbox/runtime-client.ts");
const cli = new HostCli();
const api = createRuntimeApi({
  cli,
  execProgram: readFileSync(new URL("exec.py", import.meta.url), "utf8"),
  user: "1000:1000",
});
let container: string;

before(async () => {
  await once(api.listen(socketPath), "listening");
  container = await runtime.createContainer("runner", {
    Image: "runner:latest",
    Cmd: ["sleep", "infinity"],
    Labels: { "carmel.managed.test": "1" },
    HostConfig: {
      Binds: ["C:\\Users\\me\\data:/workspace:rw,z", "/srv/media:/media:ro"],
      Memory: 512 * 1024 * 1024,
      NanoCpus: 1.5e9,
      NetworkMode: "none",
      CapDrop: ["ALL"],
    },
  });
  await runtime.startContainer(container);
});

after(() => {
  api.close();
  rmSync(dir, { recursive: true, force: true });
});

const exec = async (cmd: string[], env: string[] = []) => {
  const output = { stdout: "", stderr: "" };
  const { exitCode } = await runtime.execInContainer(
    container,
    { cmd, workingDir: dir, env },
    {
      onStdout: (chunk) => (output.stdout += chunk),
      onStderr: (chunk) => (output.stderr += chunk),
    },
  );
  return { exitCode, ...output };
};

test("container settings reach the runtime", () => {
  assert.deepEqual(cli.created[0]!.mounts, [
    { source: "C:\\Users\\me\\data", target: "/workspace", readOnly: false },
    { source: "/srv/media", target: "/media", readOnly: true },
  ]);
  const args = cli.createArgs(cli.created[0]!).join(" ");
  assert.match(args, /--memory 512M --cpus 1.5 --cap-drop ALL --network none --entrypoint sleep/);
});

test("containers are listed and inspected", async () => {
  assert.equal(await runtime.isContainerRunning(container), true);
  assert.equal(await runtime.isContainerRunning("someone-elses"), false);
  const [listed] = await runtime.listManagedContainers("carmel.managed.test=1");
  assert.deepEqual(listed, {
    Id: container,
    Created: 1_700_000_000,
    Labels: { "carmel.managed.test": "1" },
  });
});

test("commands keep their arguments, environment, output streams, and exit code", async () => {
  const result = await exec(
    ["sh", "-c", 'printf "%s|%s|" "$1" "$VALUE"; pwd; echo oops >&2; exit 7', "sh", "a 'b' \"c\""],
    ["VALUE=x=y z"],
  );
  assert.deepEqual(result, {
    exitCode: 7,
    stdout: `a 'b' "c"|x=y z|${dir}\n`,
    stderr: "oops\n",
  });
  assert.equal((await exec(["does-not-exist"])).exitCode, 127);
  assert.equal((await exec(["cat"])).exitCode, 0);
});

test("commands cannot gain privileges, and pipes break as usual", async () => {
  assert.match((await exec(["cat", "/proc/self/status"])).stdout, /NoNewPrivs:\s+1/);
  const pipe = await exec(["bash", "-c", "yes | head -1; echo ${PIPESTATUS[0]}"]);
  assert.equal(pipe.stdout, "y\n141\n");
});

test("large input and output pass through intact when the reader is slow", async () => {
  const { socket } = await runtime.attachExecStdio(container, {
    cmd: ["cat"],
    workingDir: dir,
    env: [],
  });
  const size = 12 * 1024 * 1024;
  let received = 0;
  const demux = runtime.createStreamDemuxer((_, chunk) => (received += chunk.length));
  socket.on("data", (chunk: Buffer) => {
    demux(chunk);
    socket.pause();
    setTimeout(() => socket.resume(), 1);
  });
  socket.end(Buffer.alloc(size, "x"));
  await once(socket, "close");
  assert.equal(received, size);
});

test("terminals can be resized, interrupted, and closed", async () => {
  const { execId, socket } = await runtime.attachExecTty(container, {
    cmd: ["bash", "--norc", "-i"],
    workingDir: dir,
    env: ["PS1=> ", "TERM=dumb"],
  });
  let output = "";
  socket.on("data", (chunk: Buffer) => (output += chunk));
  const waitFor = async (pattern: RegExp) => {
    const deadline = Date.now() + 5000;
    while (!pattern.test(output)) {
      assert.ok(Date.now() < deadline, `No ${pattern} in ${JSON.stringify(output)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  await waitFor(/> $/);
  assert.equal(await runtime.resizeExec(execId, 33, 101), true);
  socket.write("stty size\n");
  await waitFor(/33 101/);
  socket.write("sleep 60\n");
  await new Promise((resolve) => setTimeout(resolve, 200));
  socket.write("\x03");
  socket.write("echo pid=$$\n");
  await waitFor(/pid=\d+/);
  const pid = Number(/pid=(\d+)/.exec(output)![1]);
  socket.destroy();
  const deadline = Date.now() + 5000;
  while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal(isAlive(pid), false);
});

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
