import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { DesktopError } from "./errors.ts";

// Apps started from Finder or a desktop menu do not get the shell's PATH.
const extraPaths =
  process.platform === "win32"
    ? [
        join(process.env.ProgramFiles ?? "C:\\Program Files", "WSL"),
        join(
          process.env.ProgramFiles ?? "C:\\Program Files",
          "Docker",
          "Docker",
          "resources",
          "bin",
        ),
        join(process.env.ProgramFiles ?? "C:\\Program Files", "RedHat", "Podman"),
      ]
    : [
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
        "/opt/homebrew/bin",
        "/opt/podman/bin",
        join(homedir(), ".docker", "bin"),
      ];

const searchPath = [...(process.env.PATH ?? process.env.Path ?? "").split(delimiter), ...extraPaths]
  .filter(Boolean)
  .join(delimiter);

export const commandEnvironment = { ...process.env, PATH: searchPath };

export function findCommand(name: string): string | undefined {
  const file = process.platform === "win32" ? `${name}.exe` : name;
  for (const dir of searchPath.split(delimiter)) {
    const candidate = join(dir, file);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

export type CommandResult = { code: number; stdout: string; stderr: string };
export type RunOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Receives each complete line of either stream, for progress display. */
  onLine?: (line: string) => void;
};

const maxCapturedChars = 4 * 1024 * 1024;

export function run(
  command: string,
  args: string[],
  { timeoutMs = 60_000, signal, onLine }: RunOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: commandEnvironment,
      windowsHide: true,
      signal,
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new DesktopError("command-failed", `${describe(command, args)} timed out.`));
    }, timeoutMs);
    const output = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const) {
      const stream = child[name];
      let partial = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        output[name] = (output[name] + chunk).slice(-maxCapturedChars);
        if (!onLine) return;
        const lines = (partial + chunk).split(/[\r\n]+/);
        partial = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) onLine(line.trim());
      });
    }
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new DesktopError("command-failed", `${describe(command, args)}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, ...output });
    });
  });
}

export async function runChecked(command: string, args: string[], options?: RunOptions) {
  const result = await run(command, args, options);
  if (result.code !== 0)
    throw new DesktopError(
      "command-failed",
      `${describe(command, args)}: ${lastLines(result.stderr || result.stdout) || `exit code ${result.code}`}`,
    );
  return result.stdout;
}

/** The program and its verb, without arguments that may carry private values. */
const describe = (command: string, args: string[]) =>
  [
    command.split(/[\\/]/).at(-1),
    ...args.slice(0, 2).filter((arg) => /^[a-z][a-z-]*$/.test(arg)),
  ].join(" ");

export const lastLines = (text: string, count = 12) =>
  text.trim().split(/\r?\n/).slice(-count).join("\n");
