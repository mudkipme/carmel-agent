import { open } from "node:fs/promises";
import { posix } from "node:path";
import { FileError } from "../effectors/pi-durable/index.ts";
import type {
  GitChange,
  GitChangeArea,
  GitChangeKind,
  GitDiffSide,
  GitFileDiff,
  GitStatus,
} from "@carmel-agent/shared";
import type { AgentExecutionEnv } from "./execution-env.ts";
import { execSandboxCommand } from "./sandbox/bash-operations.ts";
import type { EnvironmentRecord } from "./sandbox/container-manager.ts";

type GitWorkspace = Pick<AgentExecutionEnv, "cwd" | "hostCwd"> & { environment: EnvironmentRecord };

export const MAX_DIFF_SIDE_BYTES = 1024 * 1024;
const MAX_STATUS_BYTES = 1024 * 1024;
const GIT = "git --no-optional-locks -c core.quotePath=false";
const CHANGE_KINDS: Record<string, GitChangeKind> = {
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type_changed",
};

export class GitRequestError extends Error {}
export const isGitRequestError = (e: unknown): e is GitRequestError | FileError =>
  e instanceof GitRequestError || e instanceof FileError;

let executeGit: typeof execSandboxCommand = execSandboxCommand;
export const setGitExecutorForTests = (executor: typeof execSandboxCommand | undefined) =>
  void (executeGit = executor ?? execSandboxCommand);

const gitFailure = (cmd: string, stderr: string) => {
  const detail = stderr.trim().split("\n").at(-1);
  return detail ? `${cmd} failed: ${detail}` : `${cmd} failed.`;
};
const workspacePrefix = (ws: GitWorkspace, toplevel: string) => {
  const rel = posix.relative(ws.cwd, toplevel);
  return rel.startsWith("..") || posix.isAbsolute(rel) ? undefined : rel;
};

export async function readGitStatus(workspace: GitWorkspace): Promise<GitStatus> {
  const res = await runGit(
    workspace,
    `top=$(${GIT} rev-parse --show-toplevel 2>/dev/null) || exit 3\nprintf '%s\\0' "$top"\n${GIT} status --porcelain=v2 --branch -z --untracked-files=all | head -c ${MAX_STATUS_BYTES + 1}`,
    {},
    MAX_STATUS_BYTES + 4096,
  );
  if (res.exitCode === 3) return { repository: false };
  if (res.exitCode !== 0) throw new Error(gitFailure("git status", res.stderr));
  const sep = res.stdout.indexOf("\0");
  const toplevel = res.stdout.slice(0, sep),
    listing = res.stdout.slice(sep + 1);
  const truncated = Buffer.byteLength(listing) > MAX_STATUS_BYTES;
  const parsed = parsePorcelainV2(listing, { truncated });
  const prefix = workspacePrefix(workspace, toplevel);
  return {
    repository: true,
    ...parsed.branch,
    changes: parsed.changes.map((c) =>
      prefix === undefined ? c : { ...c, workspacePath: posix.join(prefix, c.path) },
    ),
    truncated,
  };
}

export async function readGitFileDiff(
  env: AgentExecutionEnv,
  request: { path: string; originalPath?: string; area: GitChangeArea },
): Promise<GitFileDiff> {
  const path = normalizeRepoPath(request.path);
  const originalPath = request.originalPath ? normalizeRepoPath(request.originalPath) : undefined;
  const { area } = request;
  const spec =
    area === "staged"
      ? `HEAD:${originalPath ?? path}`
      : area === "unstaged"
        ? `:0:${path}`
        : area === "conflicted"
          ? `:2:${path}`
          : undefined;
  const first = await readBlob(env, spec);
  if (!first.repository) throw new GitRequestError("This workspace is not a git repository.");
  let modified: GitDiffSide;
  if (area === "staged") {
    const blob = await readBlob(env, `:0:${path}`);
    if (!blob.repository) throw new GitRequestError("This workspace is not a git repository.");
    modified = blob.side;
  } else {
    modified = await readWorktreeSide(env, workspacePrefix(env, first.toplevel), path);
  }
  return { path, originalPath, area, original: first.side, modified };
}

export function parsePorcelainV2(listing: string, options: { truncated?: boolean } = {}) {
  const records = listing.split("\0");
  if (records.at(-1) === "" || options.truncated) records.pop();
  const branch: { branch?: string; head?: string; ahead?: number; behind?: number } = {};
  const changes: GitChange[] = [];
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.startsWith("# branch.oid ")) {
      const oid = r.slice(13);
      if (oid !== "(initial)") branch.head = oid;
    } else if (r.startsWith("# branch.head ")) {
      const head = r.slice(14);
      if (head !== "(detached)") branch.branch = head;
    } else if (r.startsWith("# branch.ab ")) {
      const [a, b] = r.slice(12).split(" ");
      branch.ahead = Math.abs(Number(a));
      branch.behind = Math.abs(Number(b));
    } else if (r.startsWith("1 ") || r.startsWith("2 ")) {
      const fields = r.split(" "),
        renamed = r.startsWith("2 ");
      const path = fields.slice(renamed ? 9 : 8).join(" ");
      const originalPath = renamed ? records[++i] : undefined;
      const [idx, wt] = fields[1]!;
      if (idx !== ".")
        changes.push({
          path,
          ...(originalPath ? { originalPath } : {}),
          area: "staged",
          kind: CHANGE_KINDS[idx!] ?? "modified",
        });
      if (wt !== ".")
        changes.push({ path, area: "unstaged", kind: CHANGE_KINDS[wt!] ?? "modified" });
    } else if (r.startsWith("u "))
      changes.push({
        path: r.split(" ").slice(10).join(" "),
        area: "conflicted",
        kind: "conflicted",
      });
    else if (r.startsWith("? "))
      changes.push({ path: r.slice(2), area: "untracked", kind: "untracked" });
  }
  return { branch, changes };
}

export function normalizeRepoPath(path: string) {
  if (
    !path ||
    path.length > 4096 ||
    path.includes("\0") ||
    posix.isAbsolute(path) ||
    path.includes("\\")
  )
    throw new GitRequestError("Invalid path.");
  const norm = posix.normalize(path);
  if (norm === "." || norm === ".." || norm.startsWith("../") || norm.startsWith("/"))
    throw new GitRequestError("Invalid path.");
  return norm;
}

async function readBlob(
  workspace: GitWorkspace,
  spec: string | undefined,
): Promise<{ repository: false } | { repository: true; toplevel: string; side: GitDiffSide }> {
  const res = await runGit(
    workspace,
    `top=$(${GIT} rev-parse --show-toplevel 2>/dev/null) || exit 3\nprintf '%s\\0' "$top"\n[ -n "$CARMEL_GIT_SPEC" ] || { printf 'absent'; exit 0; }\nsize=$(${GIT} cat-file -s "$CARMEL_GIT_SPEC" 2>/dev/null) || { printf 'absent'; exit 0; }\nif [ "$size" -gt ${MAX_DIFF_SIDE_BYTES} ]; then printf 'too_large\\0%s' "$size"; exit 0; fi\nprintf 'text\\0'\n${GIT} cat-file blob "$CARMEL_GIT_SPEC"`,
    { CARMEL_GIT_SPEC: spec ?? "" },
    MAX_DIFF_SIDE_BYTES + 8192,
  );
  if (res.exitCode === 3) return { repository: false };
  if (res.exitCode !== 0) throw new Error(gitFailure("git cat-file", res.stderr));
  const [toplevel = "", kind = "", ...rest] = res.stdout.split("\0");
  const body = rest.join("\0");
  const side: GitDiffSide =
    kind === "too_large"
      ? { kind: "too_large", bytes: Number(body) }
      : kind === "text"
        ? body.slice(0, 8000).includes("\0")
          ? { kind: "binary" }
          : { kind: "text", text: body }
        : { kind: "absent" };
  return { repository: true, toplevel, side };
}

async function readWorktreeSide(
  env: AgentExecutionEnv,
  prefix: string | undefined,
  path: string,
): Promise<GitDiffSide> {
  if (prefix === undefined)
    throw new GitRequestError("This repository's root is outside the agent's workspace.");
  let handle;
  try {
    handle = await open(env.resolveBrowserPath(posix.join(prefix, path), "read"), "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return { kind: "absent" };
    if (stats.size > MAX_DIFF_SIDE_BYTES) return { kind: "too_large", bytes: stats.size };
    const buf = await handle.readFile();
    return buf.subarray(0, 8000).includes(0)
      ? { kind: "binary" }
      : { kind: "text", text: buf.toString("utf8") };
  } finally {
    await handle.close();
  }
}

async function runGit(
  ws: GitWorkspace,
  script: string,
  env: Record<string, string>,
  maxBytes: number,
) {
  let stdout = "",
    stdoutBytes = 0,
    stderr = "";
  const { exitCode } = await executeGit(ws.environment, script, ws.hostCwd, {
    dotEnvDir: ws.hostCwd,
    timeout: 30,
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    onStdout: (c) => {
      if (stdoutBytes < maxBytes) {
        stdoutBytes += Buffer.byteLength(c);
        stdout += c;
      }
    },
    onStderr: (c) => {
      if (stderr.length < 4096) stderr += c;
    },
  });
  return { exitCode, stdout, stderr };
}
