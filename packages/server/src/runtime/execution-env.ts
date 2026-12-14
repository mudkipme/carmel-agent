import { appendFileSync, existsSync, lstatSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, open, rename as renameFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { FileChange, FileWatcher, WatchTarget } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { agents } from "../db/schema.ts";
import {
  ExecutionError,
  FileError,
  err,
  ok,
  type Context,
  type ExecutionEnv,
  type FileInfo,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
} from "../effectors/pi-durable/index.ts";
import { errorMessage } from "../errors.ts";
import { knowledgeShellEnv } from "../knowledge/shell.ts";
import { ensureDir } from "../paths.ts";
import { readAgentEnvironment } from "../services/environments.ts";
import { execSandboxCommand } from "./sandbox/bash-operations.ts";
import {
  resolveAgentWorkspace,
  resolveEnvironmentHomeDirPath,
  resolveEnvironmentTmpDirPath,
  resolveEnvironmentWorkspacePath,
  type EnvironmentRecord,
} from "./sandbox/container-manager.ts";
import {
  buildEnvironmentMounts,
  isInsideRoot,
  remapContainerPath,
  type PathMapping,
} from "./sandbox/mountpoints.ts";
import { isSandboxConfigured, sandboxUnavailableMessage } from "./sandbox/runtime-client.ts";

export { remapContainerPath } from "./sandbox/mountpoints.ts";

type AccessMode = "address" | "read" | "write";
type DelegateMode = "read" | "write" | "metadata";
type OwnEnvMembers =
  | "id"
  | "cwd"
  | "absolutePath"
  | "joinPath"
  | "watch"
  | "renameFile"
  | "createTempDir"
  | "createTempFile"
  | "exec"
  | "cleanup"
  | "listFiles"
  | "openFileSearch";
type DelegatedMethod = Exclude<keyof ExecutionEnv, OwnEnvMembers>;
type DelegateSpec =
  | DelegateMode
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  | {
      mode: DelegateMode;
      require?: "read" | "write";
      noCreate?: true;
      map?: (env: AgentExecutionEnv, value: any) => any;
    };

const delegatedMethods: Record<DelegatedMethod, DelegateSpec> = {
  readTextFile: "read",
  readTextLines: "read",
  readBinaryFile: "read",
  truncateFile: "write",
  flushFile: "write",
  flushDir: "write",
  exists: "metadata",
  writeFile: { mode: "write", noCreate: true },
  appendFile: { mode: "write", noCreate: true },
  createDir: { mode: "write", require: "write" },
  remove: { mode: "write", require: "write" },
  fileInfo: { mode: "metadata", map: (e, i: FileInfo) => e.mapFileInfo(i) },
  canonicalPath: { mode: "metadata", map: (e, p: string) => e.toContainerPath(p) },
  listDir: {
    mode: "read",
    require: "read",
    map: (e, list: FileInfo[]) => list.map((i) => e.mapFileInfo(i)),
  },
  openTextLineReader: { mode: "read", map: (e, r) => e.wrapReader(r, { readLine: true }) },
  openBinaryReader: {
    mode: "read",
    map: (e, r) =>
      e.wrapReader(r, { info: (i: FileInfo) => e.mapFileInfo(i), read: true, scanLines: true }),
  },
  openDirReader: {
    mode: "read",
    map: (e, r) =>
      e.wrapReader(r, {
        next: (p: { entries: FileInfo[]; done: boolean }) => ({
          ...p,
          entries: p.entries.map((i) => e.mapFileInfo(i)),
        }),
      }),
  },
};

const DelegatedExecutionEnv = class {} as new () => ExecutionEnv;
const uniquePaths = (paths: string[]) => [...new Set(paths.map((p) => resolve(p)))];
const fileErrorCodes: Record<string, FileError["code"]> = {
  ENOENT: "not_found",
  EACCES: "permission_denied",
  EPERM: "permission_denied",
  ENOTDIR: "not_directory",
  EISDIR: "is_directory",
  EINVAL: "invalid",
};

export class AgentExecutionEnv extends DelegatedExecutionEnv {
  readonly id: string;
  readonly cwd: string;
  readonly hostCwd: string;
  readonly workspaceDir: string;
  readonly tmpDir: string;
  readonly homeDir: string;
  readonly sessionId?: string;
  readonly environment: EnvironmentRecord;
  private readonly node: NodeExecutionEnv;
  private readonly readRoots: string[];
  private readonly writeRoots: string[];
  private readonly mappings: PathMapping[];
  private readonly reverseMappings: PathMapping[];
  private readonly hostPathPattern: RegExp;

  constructor(
    readonly agent: typeof agents.$inferSelect,
    options: { sessionId?: string; environment?: EnvironmentRecord } = {},
  ) {
    super();
    this.sessionId = options.sessionId;
    const env = (this.environment = options.environment ?? readAgentEnvironment(agent));
    this.id = `carmel:${agent.id}`;
    const ws = resolveAgentWorkspace(agent, env);
    this.hostCwd = ws.hostPath;
    this.cwd = ws.containerPath;
    this.workspaceDir = resolve(resolveEnvironmentWorkspacePath(env));
    this.tmpDir = resolve(resolveEnvironmentTmpDirPath(env));
    this.homeDir = resolve(resolveEnvironmentHomeDirPath(env));
    if (!ws.mounted) ensureDir(this.hostCwd);
    ensureDir(this.tmpDir);
    ensureDir(this.homeDir);
    this.node = new NodeExecutionEnv({ cwd: this.hostCwd });

    const allMounts = buildEnvironmentMounts(
      this.workspaceDir,
      this.tmpDir,
      this.homeDir,
      env.mounts,
    );
    this.readRoots = uniquePaths(allMounts.map((m) => m.hostPath));
    this.writeRoots = uniquePaths(allMounts.filter((m) => !m.readOnly).map((m) => m.hostPath));
    this.mappings = [...allMounts].sort((a, b) => b.containerPath.length - a.containerPath.length);
    this.reverseMappings = this.mappings
      .flatMap(({ hostPath, containerPath }) =>
        uniquePaths([hostPath, resolveRealPath(hostPath)]).map((p) => ({
          containerPath: p,
          hostPath: containerPath,
        })),
      )
      .sort((a, b) => b.containerPath.length - a.containerPath.length);
    const roots = this.reverseMappings.map(({ containerPath }) =>
      containerPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    this.hostPathPattern = new RegExp(`(?:${roots.join("|")})(?=/|[\\s'"\\x60,:)]|$)`, "g");

    const bound = new Map<string, (...args: unknown[]) => unknown>();
    return new Proxy(this, {
      has: (t, prop) =>
        (typeof prop === "string" && prop in delegatedMethods) || Reflect.has(t, prop),
      get(t, prop, receiver) {
        if (typeof prop === "string" && Object.hasOwn(delegatedMethods, prop)) {
          let fn = bound.get(prop);
          if (!fn) {
            const m = prop as DelegatedMethod;
            fn = (...args: unknown[]) =>
              t.invokeDelegated(m, delegatedMethods[m], args[0] as string, args.slice(1));
            bound.set(prop, fn);
          }
          return fn;
        }
        return Reflect.get(t, prop, receiver);
      },
    });
  }

  toContainerPath(path: string) {
    return remapContainerPath(path, this.reverseMappings);
  }

  toAgentError(error: FileError): FileError;
  toAgentError(error: unknown): Error;
  toAgentError(error: unknown): Error {
    const message = errorMessage(error).replace(
      this.hostPathPattern,
      (root) => this.reverseMappings.find((m) => m.containerPath === root)!.hostPath,
    );
    return error instanceof FileError
      ? new FileError(
          error.code,
          message,
          error.path ? this.toContainerPath(error.path) : undefined,
          error,
        )
      : new Error(message, error instanceof Error ? { cause: error } : undefined);
  }

  resolveAuthorizedPath(path: string, mode: AccessMode = "read", workspaceOnly = false) {
    if (mode === "read" && !this.agent.permissions.read && !this.agent.permissions.edit)
      throw new FileError("permission_denied", "Read permission is disabled for this agent.", path);
    if (mode === "write" && !this.agent.permissions.write && !this.agent.permissions.edit)
      throw new FileError(
        "permission_denied",
        "Write permission is disabled for this agent.",
        path,
      );
    const clean = path.startsWith("@") ? path.slice(1) : path;
    const normalized = isAbsolute(clean) ? resolve(clean) : undefined;
    const hostRoot =
      normalized && this.reverseMappings.find((m) => isInsideRoot(m.containerPath, normalized));
    const containerRoot =
      normalized && this.mappings.find((m) => isInsideRoot(m.containerPath, normalized));
    const isHost =
      hostRoot &&
      (!containerRoot || hostRoot.containerPath.length > containerRoot.containerPath.length);
    const remapped = isHost ? normalized! : remapContainerPath(clean, this.mappings);
    const abs = isAbsolute(remapped) ? resolve(remapped) : resolve(this.hostCwd, remapped || ".");
    const roots = workspaceOnly
      ? [this.hostCwd]
      : mode === "write"
        ? this.writeRoots
        : this.readRoots;
    try {
      assertInsideAllowedRoots(abs, roots, path);
    } catch (error) {
      throw this.toAgentError(error);
    }
    return abs;
  }

  resolveBrowserPath(path: string, mode: AccessMode = "read") {
    if (isAbsolute(path)) throw new FileError("invalid", "Absolute paths are not allowed.", path);
    return this.resolveAuthorizedPath(path.replaceAll("\\", "/").replace(/^\/+/, ""), mode, true);
  }

  toWorkspaceRelativePath(path: string) {
    return relative(this.hostCwd, this.resolveAuthorizedPath(path, "address", true)).replaceAll(
      "\\",
      "/",
    );
  }

  absolutePath(path: string, context: Context) {
    return this.fileResult(path, context, () =>
      this.toContainerPath(this.resolveAuthorizedPath(path, "address")),
    );
  }

  async joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "Operation aborted."));
    const joined = await this.node.joinPath(parts, context);
    return joined.ok ? this.absolutePath(joined.value, context) : joined;
  }

  async watch(
    targets: readonly WatchTarget[],
    onChange: (change: FileChange) => void,
    context: Context,
  ): Promise<Result<FileWatcher, FileError>> {
    try {
      return this.mapFileResult(
        await this.node.watch(
          targets.map((t) => ({ ...t, path: this.resolveAuthorizedPath(t.path, "read") })),
          (c) =>
            onChange(
              c.kind === "paths"
                ? { kind: "paths", paths: c.paths.map((p) => this.toContainerPath(p)) }
                : c.kind === "failed"
                  ? { kind: "failed", error: this.toAgentError(c.error) }
                  : c,
            ),
          context,
        ),
      );
    } catch (error) {
      return err(this.toAgentError(toFileError(error, this.cwd)));
    }
  }

  renameFile(from: string, to: string, context: Context) {
    return this.rename(from, to, false, context);
  }

  rename(from: string, to: string, workspaceOnly = false, context?: Context) {
    return this.fileResult(from, context, () => {
      const rp = (p: string) =>
        workspaceOnly
          ? this.resolveBrowserPath(p, "write")
          : this.resolveAuthorizedPath(p, "write");
      return renameFile(rp(from), rp(to));
    });
  }

  createTempDir(prefix: string | undefined, context: Context) {
    return this.fileResult(this.tmpDir, context, async () =>
      this.toContainerPath(
        await mkdtemp(resolve(this.tmpDir, basename(prefix || "tmp-") || "tmp-")),
      ),
    );
  }

  createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context) {
    return this.fileResult(this.tmpDir, context, async () => {
      const dir = await mkdtemp(
        resolve(this.tmpDir, basename(options?.prefix || "tmp-") || "tmp-"),
      );
      const path = resolve(dir, `file${options?.suffix ? basename(options.suffix) : ""}`);
      await (await open(path, "wx")).close();
      return this.toContainerPath(path);
    });
  }

  async createFileExclusive(path: string, workspaceOnly = false): Promise<Result<void, FileError>> {
    if (!this.agent.permissions.write)
      return err(
        new FileError("permission_denied", "Write permission is disabled for this agent.", path),
      );
    return this.fileResult(path, undefined, async () => {
      const p = workspaceOnly
        ? this.resolveBrowserPath(path, "write")
        : this.resolveAuthorizedPath(path, "write");
      await (await open(p, "wx")).close();
    });
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (!this.agent.permissions.bash)
      return err(
        new ExecutionError("shell_unavailable", "Bash permission is disabled for this agent."),
      );
    if (context.abortSignal?.aborted)
      return err(new ExecutionError("aborted", "Operation aborted."));
    let callbackFailed = false,
      buffered = "",
      bytes = 0,
      lines = 0;
    let spillPath: string | undefined;
    try {
      const cwd = this.resolveAuthorizedPath(options?.cwd ?? this.cwd, "address");
      if (!isSandboxConfigured())
        return err(new ExecutionError("shell_unavailable", sandboxUnavailableMessage()));
      const emit = (chunk: string, stream: "stdout" | "stderr") => {
        if (!chunk) return;
        if (options?.spill) {
          bytes += Buffer.byteLength(chunk);
          lines += chunk.split("\n").length - 1;
          if (spillPath) appendFileSync(spillPath, chunk);
          else if (
            (buffered += chunk) &&
            (bytes > options.spill.afterBytes || lines > options.spill.afterLines)
          ) {
            spillPath = resolve(this.tmpDir, `output-${crypto.randomUUID()}.txt`);
            writeFileSync(spillPath, buffered, { mode: 0o600, flag: "wx" });
            buffered = "";
          }
        }
        try {
          options?.onOutput?.(chunk, context, { stream });
        } catch (error) {
          callbackFailed = true;
          throw error;
        }
      };
      const shellCommand =
        typeof command === "string"
          ? command
          : command.map((a) => "'" + a.replaceAll("'", "'\"'\"'") + "'").join(" ");
      const res = await execSandboxCommand(this.environment, shellCommand, cwd, {
        onStdout: (c) => emit(c, "stdout"),
        onStderr: (c) => emit(c, "stderr"),
        signal: context.abortSignal,
        timeout: options?.timeout,
        defaults: knowledgeShellEnv(this.agent),
        dotEnvDir: this.hostCwd,
        env: options?.env,
        sessionId: this.sessionId,
      });
      return ok({
        exitCode: res.exitCode ?? 1,
        ...(spillPath ? { spillPath: this.toContainerPath(spillPath) } : {}),
      });
    } catch (error) {
      const message = this.toAgentError(error).message;
      const code = context.abortSignal?.aborted
        ? "aborted"
        : message.startsWith("timeout:")
          ? "timeout"
          : callbackFailed
            ? "callback_error"
            : "spawn_error";
      const failure = new ExecutionError(code, message, error instanceof Error ? error : undefined);
      failure.spillPath = spillPath ? this.toContainerPath(spillPath) : undefined;
      return err(failure);
    }
  }

  cleanup(context: Context) {
    return this.node.cleanup(context);
  }

  mapFileInfo(info: FileInfo): FileInfo {
    return { ...info, path: this.toContainerPath(info.path) };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  wrapReader<T extends { close: (ctx: Context) => Promise<void> }>(
    reader: T,
    methods: Record<string, true | ((v: any) => any)>,
  ): T {
    const wrapped: Record<string, unknown> = { close: (ctx: Context) => reader.close(ctx) };
    for (const [name, transform] of Object.entries(methods)) {
      const fn = (
        reader as unknown as Record<
          string,
          (...a: unknown[]) => Promise<Result<unknown, FileError>>
        >
      )[name]!;
      wrapped[name] = async (...args: unknown[]) =>
        this.mapFileResult(
          await fn.apply(reader, args),
          typeof transform === "function" ? transform : undefined,
        );
    }
    return wrapped as T;
  }

  private mapFileResult<T, U = T>(
    result: Result<T, FileError>,
    map?: (v: T) => U,
  ): Result<U, FileError> {
    return result.ok
      ? ok((map ? map(result.value) : result.value) as U)
      : err(this.toAgentError(result.error));
  }

  private async invokeDelegated(
    method: DelegatedMethod,
    rawSpec: DelegateSpec,
    path: string,
    rest: unknown[],
  ) {
    const spec = typeof rawSpec === "string" ? { mode: rawSpec } : rawSpec;
    if (spec.require === "read" && !this.agent.permissions.read)
      return err(
        new FileError("permission_denied", "Read permission is disabled for this agent.", path),
      );
    if (spec.require === "write" && !this.agent.permissions.write)
      return err(
        new FileError("permission_denied", "Write permission is disabled for this agent.", path),
      );
    if ((rest.at(-1) as Context | undefined)?.abortSignal?.aborted)
      return err(new FileError("aborted", "Operation aborted.", path));
    const mode: AccessMode =
      spec.mode === "metadata"
        ? this.agent.permissions.read || this.agent.permissions.edit
          ? "read"
          : "write"
        : spec.mode;
    const nodeFn = this.node[method] as (...args: unknown[]) => Promise<Result<unknown, FileError>>;
    try {
      const resolved = this.resolveAuthorizedPath(path, mode);
      if (spec.noCreate && !this.agent.permissions.write && !existsSync(resolved))
        return err(
          this.toAgentError(
            new FileError("permission_denied", "Edit permission cannot create files.", resolved),
          ),
        );
      return this.mapFileResult(
        await nodeFn.apply(this.node, [resolved, ...rest]),
        spec.map ? (v) => spec.map!(this, v) : undefined,
      );
    } catch (error) {
      return err(this.toAgentError(toFileError(error, path)));
    }
  }

  private async fileResult<T>(
    path: string,
    context: Context | undefined,
    op: () => T | Promise<T>,
  ): Promise<Result<T, FileError>> {
    if (context?.abortSignal?.aborted)
      return err(new FileError("aborted", "Operation aborted.", path));
    try {
      return ok(await op());
    } catch (error) {
      return err(this.toAgentError(toFileError(error, path)));
    }
  }
}

function assertInsideAllowedRoots(absolutePath: string, roots: string[], displayPath: string) {
  const norm = resolve(absolutePath);
  const real = resolveRealPath(norm);
  for (const root of roots) {
    const normRoot = resolve(root);
    const realRoot = resolveRealPath(normRoot);
    if (
      (isInsideRoot(normRoot, norm) || isInsideRoot(realRoot, norm)) &&
      isInsideRoot(realRoot, real)
    )
      return;
  }
  throw new FileError(
    "permission_denied",
    `Path is outside the agent working directory: ${displayPath}`,
    absolutePath,
  );
}

function resolveRealPath(absolutePath: string): string {
  let cur = resolve(absolutePath);
  const trailing: string[] = [];
  for (;;) {
    try {
      lstatSync(cur);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      const parent = dirname(cur);
      if (parent === cur) return cur;
      trailing.unshift(basename(cur));
      cur = parent;
    }
  }
  const realBase = realpathSync(cur);
  return trailing.length ? resolve(realBase, ...trailing) : realBase;
}

function toFileError(error: unknown, path: string) {
  if (error instanceof FileError) return error;
  const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
  return new FileError(
    fileErrorCodes[code] ?? "unknown",
    errorMessage(error),
    path,
    error instanceof Error ? error : undefined,
  );
}
