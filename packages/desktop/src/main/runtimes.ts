import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RuntimeId, RuntimeStatus } from "../shared/types.ts";
import { ContainerCli } from "./container-cli.ts";
import { DesktopError } from "./errors.ts";
import { commandEnvironment, findCommand, run, runChecked } from "./process.ts";

type Detected = Omit<RuntimeStatus, "id" | "isDefault">;
type Report = (detail: string) => void;

export type Runtime = {
  id: RuntimeId;
  /** The Docker API socket. Other runtimes are used through their command line. */
  socketPath?: string;
  detect: () => Promise<Detected>;
  install?: (report: Report) => Promise<void>;
  startService?: (report: Report) => Promise<void>;
  command: string;
};

const linuxPodman: Runtime = {
  id: "podman",
  command: "podman",
  socketPath: join(process.env.XDG_RUNTIME_DIR ?? "/run", "podman", "podman.sock"),
  async detect() {
    if (process.getuid?.() === 0) return { state: "unsupported", reason: "requires-non-root" };
    const podman = findCommand("podman");
    if (!podman) {
      const install = podmanInstallCommand();
      return install
        ? { state: "missing", installs: install.join(" ") }
        : { state: "unsupported", reason: "no-package-manager" };
    }
    return {
      state: (await isListening(linuxPodman.socketPath!)) ? "ready" : "stopped",
      version: await versionOf(podman),
    };
  },
  async install(report) {
    const install = podmanInstallCommand();
    if (!install) throw new DesktopError("no-package-manager");
    await runChecked("pkexec", install, { timeoutMs: 30 * 60_000, onLine: report });
  },
  async startService() {
    await run("systemctl", ["--user", "enable", "--now", "podman.socket"]).catch(() => undefined);
    // `systemctl` can report success without a running systemd.
    if (!(await isListening(linuxPodman.socketPath!))) {
      rmSync(linuxPodman.socketPath!, { force: true });
      mkdirSync(dirname(linuxPodman.socketPath!), { recursive: true });
      spawn(
        requireCommand("podman"),
        ["system", "service", "--time=0", `unix://${linuxPodman.socketPath}`],
        { detached: true, stdio: "ignore", env: commandEnvironment },
      ).unref();
    }
    await waitFor(() => isListening(linuxPodman.socketPath!));
  },
};

const linuxDocker: Runtime = {
  id: "docker",
  command: "docker",
  socketPath: "/var/run/docker.sock",
  async detect() {
    if (process.getuid?.() === 0) return { state: "unsupported", reason: "requires-non-root" };
    const docker = findCommand("docker");
    const version = docker && (await versionOf(docker));
    // Podman can install a `docker` command of its own.
    if (!docker || !version || !existsSync(linuxDocker.socketPath!)) return { state: "missing" };
    try {
      accessSync(linuxDocker.socketPath!, constants.R_OK | constants.W_OK);
    } catch {
      return { state: "unsupported", version, reason: "docker-permission" };
    }
    const info = await run(docker, ["info", "--format", "{{json .SecurityOptions}}"]);
    if (/rootless|userns/.test(info.stdout))
      return { state: "unsupported", version, reason: "docker-user-namespaces" };
    return { state: info.code === 0 ? "ready" : "stopped", version };
  },
};

/** Docker Desktop, Podman Machine, and compatible apps on macOS and Windows. */
const existingVirtualMachine = (id: "docker" | "podman"): Runtime => ({
  id,
  command: id,
  async detect() {
    const command = findCommand(id);
    if (!command) return { state: "missing" };
    const version = await versionOf(command);
    const { code } = await run(command, ["info"], { timeoutMs: 15_000 }).catch(() => ({ code: 1 }));
    return code === 0
      ? { state: "ready", version }
      : { state: "unsupported", version, reason: "runtime-not-running" };
  },
});

const appleContainerRelease = "1.8.0";

const appleContainer: Runtime = {
  id: "apple-container",
  command: "container",
  async detect() {
    if (process.arch !== "arm64") return { state: "unsupported", reason: "requires-apple-silicon" };
    const macos = await runChecked("/usr/bin/sw_vers", ["-productVersion"]);
    if (Number.parseInt(macos, 10) < 26)
      return { state: "unsupported", reason: "requires-macos-26" };
    const container = findCommand("container");
    const version = container && (await versionOf(container));
    if (!container || !version || !isAtLeast(version, "1.0.0"))
      return { state: "missing", version, installs: `Apple Container ${appleContainerRelease}` };
    // Homebrew's CLI can report an unregistered launchd service even when the API works.
    const running = (await run(container, ["list", "--quiet"])).code === 0;
    return { state: running ? "ready" : "stopped", version };
  },
  async install(report) {
    const dir = mkdtempSync(join(tmpdir(), "carmel-container-"));
    try {
      const file = join(dir, "container.pkg");
      writeFileSync(file, await downloadAppleContainer(report));
      const assessment = await run("/usr/sbin/spctl", ["--assess", "--type", "install", file]);
      if (assessment.code !== 0)
        throw new DesktopError("install-verification", assessment.stderr.trim());
      await runChecked(
        "/usr/bin/osascript",
        [
          "-e",
          `do shell script "/usr/sbin/installer -pkg " & quoted form of "${file}" & " -target /" with administrator privileges`,
        ],
        { timeoutMs: 30 * 60_000 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  async startService(report) {
    await runChecked(requireCommand("container"), ["system", "start", "--enable-kernel-install"], {
      timeoutMs: 15 * 60_000,
      onLine: report,
    });
  },
};

async function downloadAppleContainer(report: Report) {
  const name = `container-${appleContainerRelease}-installer-signed.pkg`;
  report(name);
  const release = await fetchChecked(
    `https://api.github.com/repos/apple/container/releases/tags/${appleContainerRelease}`,
  );
  const { assets } = (await release.json()) as {
    assets: Array<{ name: string; digest?: string; browser_download_url: string }>;
  };
  const asset = assets.find((candidate) => candidate.name === name);
  if (!asset?.digest) throw new DesktopError("install-verification", `${name} has no digest.`);
  const response = await fetchChecked(asset.browser_download_url);
  const content = Buffer.from(await response.arrayBuffer());
  const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  if (digest !== asset.digest) throw new DesktopError("install-verification", name);
  return content;
}

// 3.0.5 is the first release that can drop a container's Linux capabilities.
const minimumWslVersion = "3.0.5";

const wslc: Runtime = {
  id: "wslc",
  command: "wslc",
  async detect() {
    const installs = "wsl --install --no-distribution && wsl --update";
    const command = findCommand("wslc");
    if (!command) return { state: "missing", installs };
    const { stdout } = await run(command, ["version", "--format", "json"]);
    const version = findVersion(stdout);
    return version && isAtLeast(version, minimumWslVersion)
      ? { state: "ready", version }
      : { state: "missing", version, installs };
  },
  async install() {
    // `wsl --install` fails harmlessly when only the update is needed.
    const commands =
      "wsl.exe --install --no-distribution; wsl.exe --update; if ($LASTEXITCODE) { exit 1 }";
    const encoded = Buffer.from(commands, "utf16le").toString("base64");
    await runChecked(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile','-EncodedCommand','${encoded}'; exit $p.ExitCode`,
      ],
      { timeoutMs: 60 * 60_000 },
    );
    if ((await wslc.detect()).state !== "ready") throw new DesktopError("restart-required");
  },
};

const runtimes: Runtime[] =
  process.platform === "darwin"
    ? [appleContainer, existingVirtualMachine("docker"), existingVirtualMachine("podman")]
    : process.platform === "win32"
      ? [wslc, existingVirtualMachine("docker"), existingVirtualMachine("podman")]
      : [linuxPodman, linuxDocker];

export function getRuntime(id: RuntimeId) {
  const runtime = runtimes.find((candidate) => candidate.id === id);
  if (!runtime) throw new DesktopError("runtime-missing", id);
  return runtime;
}

/** The platform's default first, then other runtimes that are already installed. */
export async function detectRuntimes(): Promise<RuntimeStatus[]> {
  const detected = await Promise.all(
    runtimes.map(async (runtime, index) => ({
      id: runtime.id,
      isDefault: index === 0,
      ...(await runtime.detect()),
    })),
  );
  return detected.filter((runtime) => runtime.isDefault || runtime.state !== "missing");
}

export async function prepareRuntime(
  runtime: Runtime,
  { install, report }: { install: boolean; report: Report },
) {
  let status = await runtime.detect();
  if (status.state === "missing") {
    if (!install || !runtime.install) throw new DesktopError("runtime-missing", runtime.id);
    await runtime.install(report);
    status = await runtime.detect();
  }
  if (status.state === "stopped" && runtime.startService) {
    await runtime.startService(report);
    status = await runtime.detect();
  }
  if (status.state !== "ready")
    throw new DesktopError(status.reason ?? "runtime-not-running", runtime.id);
  return new ContainerCli(runtime.id, runtimeCommand(runtime));
}

export const runtimeCommand = (runtime: Runtime) => requireCommand(runtime.command);

function requireCommand(name: string) {
  const command = findCommand(name);
  if (!command) throw new DesktopError("runtime-missing", name);
  return command;
}

function podmanInstallCommand() {
  for (const [manager, ...args] of [
    ["apt-get", "install", "-y", "podman"],
    ["dnf", "install", "-y", "podman"],
    ["pacman", "-S", "--noconfirm", "podman"],
    ["zypper", "--non-interactive", "install", "podman"],
  ] as [string, ...string[]][]) {
    const command = findCommand(manager);
    if (command && !isImageBasedSystem()) return [command, ...args];
  }
  return undefined;
}

const isImageBasedSystem = () => {
  try {
    return (
      existsSync("/run/ostree-booted") ||
      /steamos|nixos/.test(readFileSync("/etc/os-release", "utf8"))
    );
  } catch {
    return false;
  }
};

async function versionOf(command: string) {
  const { code, stdout } = await run(command, ["--version"], { timeoutMs: 15_000 });
  if (code !== 0) return undefined;
  if (/podman/i.test(stdout) && !/podman(\.exe)?$/i.test(command)) return undefined;
  return findVersion(stdout);
}

export const findVersion = (text: string) => /\d+\.\d+\.\d+/.exec(text)?.[0];

export function isAtLeast(version: string, minimum: string) {
  const [actual, required] = [version, minimum].map((v) => v.split(".").map(Number));
  for (const [index, part] of required!.entries())
    if (actual![index] !== part) return (actual![index] ?? 0) > part;
  return true;
}

async function fetchChecked(url: string) {
  const response = await fetch(url, { headers: { "user-agent": "carmel-agent-desktop" } });
  if (!response.ok) throw new DesktopError("unreachable", `${url} returned ${response.status}.`);
  return response;
}

const isListening = (socketPath: string) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(socketPath, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition()) && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 200));
}
