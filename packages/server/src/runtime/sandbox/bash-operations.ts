import { readEnvironmentSecretEnv } from "../../services/environment-secrets.ts";
import { readWorkspaceDotEnv } from "../workspace-dotenv.ts";
import {
  ensureEnvironmentContainer,
  killEnvironmentContainer,
  toContainerWorkdir,
  type EnvironmentRecord,
} from "./container-manager.ts";
import { runnerEnvironment } from "./environment.ts";
import {
  execInContainer,
  isSandboxConfigured,
  sandboxUnavailableMessage,
} from "./runtime-client.ts";
import { createSecretRedactor } from "./redaction.ts";

export type SandboxExecOptions = {
  sessionId?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  signal?: AbortSignal;
  timeout?: number;
  defaults?: Record<string, string>;
  dotEnvDir?: string;
  env?: Record<string, string>;
};

const execMarker = "CARMEL_EXEC_ID";
const killExecScript = `for pass in 1 2 3 4 5; do
  found=
  for proc in /proc/[0-9]*; do
    if grep -qxzF "${execMarker}=$1" "$proc/environ" 2>/dev/null; then
      kill -KILL "\${proc#/proc/}" 2>/dev/null && found=1
    fi
  done
  [ -n "$found" ] || exit 0
done
exit 1`;

export async function execSandboxCommand(
  environment: EnvironmentRecord,
  command: string,
  cwd: string,
  options: SandboxExecOptions,
) {
  if (!isSandboxConfigured()) throw new Error(sandboxUnavailableMessage());
  // Read secrets & .env per exec so rotations/edits apply without restarting the runner.
  const secrets = readEnvironmentSecretEnv(environment.id, options.sessionId);
  const dotEnv = options.dotEnvDir ? readWorkspaceDotEnv(options.dotEnvDir) : {};
  const containerId = await ensureEnvironmentContainer(environment);
  const workingDir = toContainerWorkdir(environment, cwd);
  const execId = crypto.randomUUID();
  const hasTimeout = typeof options.timeout === "number" && options.timeout > 0;
  const cmd = hasTimeout
    ? ["timeout", "--signal=KILL", String(Math.ceil(options.timeout!)), "bash", "-lc", command]
    : ["bash", "-lc", command];

  const stdoutRedactor = createSecretRedactor(secrets);
  const stderrRedactor = createSecretRedactor(secrets);
  const emit = (cb: ((chunk: string) => void) | undefined, text: string) => {
    if (text) cb?.(text);
  };

  let timedOut = false;
  let backstop: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => void killSandboxExec(environment.id, containerId, execId);
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (hasTimeout) {
      backstop = setTimeout(
        () => {
          timedOut = true;
          void killSandboxExec(environment.id, containerId, execId);
        },
        (options.timeout! + 5) * 1000,
      );
    }

    const env = sandboxEnv({ ...options.defaults, ...dotEnv, ...options.env }, secrets).filter(
      (entry) => !entry.startsWith(`${execMarker}=`),
    );
    env.push(`${execMarker}=${execId}`);
    const { exitCode } = await execInContainer(
      containerId,
      { cmd, workingDir, env },
      {
        onStdout: (chunk) => emit(options.onStdout, stdoutRedactor.push(chunk.toString("utf8"))),
        onStderr: (chunk) => emit(options.onStderr, stderrRedactor.push(chunk.toString("utf8"))),
        signal: options.signal,
      },
    );

    if (hasTimeout && (timedOut || exitCode === 124 || exitCode === 137))
      throw new Error(`timeout:${options.timeout}`);
    return { exitCode };
  } finally {
    if (backstop) clearTimeout(backstop);
    options.signal?.removeEventListener("abort", onAbort);
    emit(options.onStdout, stdoutRedactor.flush());
    emit(options.onStderr, stderrRedactor.flush());
  }
}

async function killSandboxExec(environmentId: string, containerId: string, execId: string) {
  try {
    const { exitCode } = await execInContainer(
      containerId,
      { cmd: ["sh", "-c", killExecScript, "sh", execId], workingDir: "/", env: [] },
      { onStdout: () => {}, onStderr: () => {}, signal: AbortSignal.timeout(10_000) },
    );
    if (exitCode === 0) return;
  } catch {
    // Fall through to removing the runner.
  }
  await killEnvironmentContainer(environmentId).catch(() => {});
}

// Never inherit server env; apply secrets last so overrides/.env cannot shadow credentials.
export function sandboxEnv(
  overrides?: Record<string, string>,
  secrets: ReadonlyArray<{ name: string; value: string }> = [],
) {
  const values = new Map(Object.entries(runnerEnvironment));
  const assign = (name: string, value: string) => {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !value.includes("\0")) values.set(name, value);
  };
  for (const [name, value] of Object.entries(overrides ?? {})) assign(name, value);
  for (const secret of secrets) assign(secret.name, secret.value);
  return [...values].map(([name, value]) => `${name}=${value}`);
}
