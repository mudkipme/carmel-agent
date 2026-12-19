import { type Context, type Next } from "hono";
import { createReadStream, createWriteStream } from "node:fs";
import { cp, mkdir, rename as renameFile, rm } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as Shared from "@carmel-agent/shared";
import * as S from "../openapi/schemas.ts";
import { createRouter, download, image, mount, queryParam } from "../openapi/routes.ts";
import { BACKGROUND_CONTEXT, FileError, type Result } from "../effectors/pi-durable/index.ts";
import { agents } from "../db/schema.ts";
import type { AuthVariables } from "../auth.ts";
import { errorMessage, HttpError } from "../errors.ts";
import { AgentExecutionEnv } from "../runtime/execution-env.ts";
import { zipArchive, type ZipEntry } from "../runtime/zip.ts";

type AgentRecord = typeof agents.$inferSelect;
type ReadVisibleAgent = (userId: string, agentId: string) => AgentRecord | undefined;
type AgentFilesEnv = {
  Variables: AuthVariables & { agent: AgentRecord; agentEnv: AgentExecutionEnv };
};

const fsCtx = BACKGROUND_CONTEXT;
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const MAX_UPLOAD_BYTES = 2 * GiB;
const MAX_ARCHIVE_BYTES = 2 * GiB;
const MAX_ARCHIVE_ENTRIES = 20_000;
const IMAGE_TYPES: Record<string, string> = Object.fromEntries(
  "apng:apng avif:avif gif:gif jpg:jpeg jpeg:jpeg png:png svg:svg+xml webp:webp"
    .split(" ")
    .map((p) => {
      const [ext, sub] = p.split(":");
      return [`.${ext}`, `image/${sub}`];
    }),
);
const queryPath = queryParam("path", { type: "string" }, { required: true });

export function createAgentFilesRoute(readVisibleAgent: ReadVisibleAgent) {
  const route = createRouter<AgentFilesEnv>();
  const onRead = mount(route, "Files", { errors: [400], middleware: requireRead });
  const onWrite = mount(route, "Files", { errors: [400], middleware: requireWrite });
  const onEdit = mount(route, "Files", { errors: [400], middleware: requireWriteOrEdit });

  route.onError((err, c) => fileError(c, err));
  const ctxMw = agentFileContext(readVisibleAgent);
  route.use("/:id/files", ctxMw);
  route.use("/:id/files/*", ctxMw);

  onRead(
    "GET /{id}/files listAgentFiles",
    { q: ["path", queryParam("showHidden", { type: "boolean" })], ok: [S.FileListSchema, "Files"] },
    async (c) => {
      const env = c.get("agentEnv");
      const dir = env.resolveBrowserPath(c.req.query("path") ?? "", "read");
      if ((await fileInfo(env, dir)).kind !== "directory")
        throw new HttpError("Path is not a directory.", 400);
      return {
        path: env.toWorkspaceRelativePath(dir),
        entries: await readDirectoryEntries(env, dir, c.req.query("showHidden") === "true"),
      } satisfies Shared.AgentFileList;
    },
  );

  onRead(
    "GET /{id}/files/content getAgentFileContent",
    { q: [queryPath], ok: [S.FileContentSchema, "Content"], errors: [400, 413] },
    async (c) => {
      const env = c.get("agentEnv");
      const { filePath, file } = await readFileMeta(
        env,
        c.req.query("path") ?? "",
        4 * MiB,
        "File is too large to edit.",
      );
      const bytes = unwrap(await env.readBinaryFile(filePath, fsCtx));
      if (bytes.includes(0))
        throw new FileError("invalid", "Binary files cannot be edited.", filePath);
      return {
        path: env.toWorkspaceRelativePath(filePath),
        content: new TextDecoder().decode(bytes),
        updatedAt: file.mtimeMs,
      } satisfies Shared.AgentFileContent;
    },
  );

  onRead(
    "GET /{id}/files/raw getAgentFileImage",
    { q: [queryPath], errors: [400, 413, 415], responses: { 200: image } },
    async (c) => {
      const env = c.get("agentEnv");
      const { filePath } = await readFileMeta(
        env,
        c.req.query("path") ?? "",
        32 * MiB,
        "File is too large to preview.",
      );
      const contentType = IMAGE_TYPES[extname(filePath).toLowerCase()] ?? "";
      if (!contentType) throw new HttpError("File is not a supported image.", 415);
      return c.body(unwrap(await env.readBinaryFile(filePath, fsCtx)).buffer as ArrayBuffer, 200, {
        "content-type": contentType,
        "cache-control": "no-store",
      });
    },
  );

  onEdit(
    "PUT /{id}/files/content putAgentFileContent",
    { body: Shared.fileContentRequestSchema, ok: [S.FileContentSchema, "Content"] },
    async (c) => {
      const body = c.req.valid("json");
      if (!body.path || typeof body.content !== "string")
        throw new HttpError("Path and content are required.", 400);
      const env = c.get("agentEnv");
      const filePath = env.resolveBrowserPath(body.path, "write");
      unwrap(await env.writeFile(filePath, body.content, fsCtx));
      return {
        path: env.toWorkspaceRelativePath(filePath),
        content: body.content,
        updatedAt: (await fileInfo(env, filePath)).mtimeMs,
      } satisfies Shared.AgentFileContent;
    },
  );

  onWrite(
    "POST /{id}/files createAgentFile",
    {
      body: Shared.createFileEntryRequestSchema,
      status: 201,
      ok: [S.FileEntrySchema, "Entry"],
      errors: [400, 409],
    },
    async (c) => {
      const body = c.req.valid("json");
      if (!body.path || (body.type !== "file" && body.type !== "directory"))
        throw new HttpError("Path and type are required.", 400);
      const env = c.get("agentEnv");
      const targetPath = env.resolveBrowserPath(body.path, "write");
      if (await pathExists(env, targetPath)) throw new HttpError("Path already exists.", 409);
      unwrap(
        body.type === "directory"
          ? await env.createDir(targetPath, { recursive: false }, fsCtx)
          : await env.createFileExclusive(body.path, true),
      );
      return toFileEntry(env, targetPath);
    },
  );

  onEdit(
    "PATCH /{id}/files renameAgentFile",
    {
      body: Shared.renameFileEntryRequestSchema,
      ok: [S.FileEntrySchema, "Entry"],
      errors: [400, 409],
    },
    async (c) => {
      const body = c.req.valid("json");
      if (!body.path || !body.newPath) throw new HttpError("Path and newPath are required.", 400);
      const env = c.get("agentEnv");
      const nextPath = env.resolveBrowserPath(body.newPath, "write");
      if (await pathExists(env, nextPath)) throw new HttpError("Path already exists.", 409);
      unwrap(await env.rename(body.path, body.newPath, true));
      return toFileEntry(env, nextPath);
    },
  );

  onWrite("DELETE /{id}/files deleteAgentFile", { q: [queryPath], ok: true }, async (c) => {
    const env = c.get("agentEnv");
    const targetPath = env.resolveBrowserPath(c.req.query("path") ?? "", "write");
    if (targetPath === env.hostCwd)
      throw new HttpError("The working directory cannot be deleted.", 400);
    unwrap(await env.remove(targetPath, { recursive: true }, fsCtx));
  });

  onRead(
    "GET /{id}/files/download downloadAgentFiles",
    {
      description: "One file streams as-is; a directory or several paths stream as a zip archive.",
      q: [
        queryParam(
          "path",
          { type: "array", items: { type: "string" } },
          { required: true, explode: true },
        ),
      ],
      errors: [400, 404],
      responses: { 200: download },
    },
    async (c) => {
      const env = c.get("agentEnv");
      const requested = (c.req.queries("path") ?? []).map((p) => p.trim()).filter(Boolean);
      if (!requested.length) throw new HttpError("At least one path is required.", 400);
      const targets = [];
      for (const path of requested) {
        const absolutePath = env.resolveBrowserPath(path, "read");
        targets.push({ absolutePath, info: await fileInfo(env, absolutePath) });
      }
      const single = targets.length === 1 ? targets[0] : undefined;
      if (single?.info.kind === "file")
        return downloadResponse(
          c,
          createReadStream(single.absolutePath),
          "application/octet-stream",
          basename(single.absolutePath),
          single.info.size,
        );
      const entries = await collectArchiveEntries(
        env,
        targets.map((t) => t.absolutePath),
      );
      const archiveName = single
        ? `${single.absolutePath === env.hostCwd ? "workspace" : basename(single.absolutePath)}.zip`
        : "files.zip";
      return downloadResponse(
        c,
        Readable.from(zipArchive(entries)),
        "application/zip",
        archiveName,
      );
    },
  );

  onWrite(
    "PUT /{id}/files/upload uploadAgentFile",
    {
      q: [queryPath, queryParam("overwrite", { type: "boolean" })],
      requestBody: {
        required: true,
        content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
      },
      status: 201,
      ok: [S.FileEntrySchema, "Entry"],
      errors: [400, 409, 413],
    },
    async (c) => {
      const requestedPath = (c.req.query("path") ?? "").trim();
      if (!requestedPath || requestedPath.endsWith("/"))
        throw new HttpError("A file path is required.", 400);
      const declaredSize = Number(c.req.header("content-length"));
      if (Number.isFinite(declaredSize) && declaredSize > MAX_UPLOAD_BYTES)
        throw new HttpError("File is too large to upload.", 413);
      const env = c.get("agentEnv");
      const targetPath = env.resolveBrowserPath(requestedPath, "write");
      if (targetPath === env.hostCwd) throw new HttpError("A file path is required.", 400);
      if (await pathExists(env, targetPath)) {
        if (c.req.query("overwrite") !== "true") throw new HttpError("Path already exists.", 409);
        if ((await fileInfo(env, targetPath)).kind !== "file")
          throw new HttpError("Path is not a file.", 400);
      }
      await mkdir(env.resolveBrowserPath(dirname(requestedPath), "write"), { recursive: true });
      await streamUpload(c.req.raw.body, targetPath);
      return toFileEntry(env, targetPath);
    },
  );

  onWrite(
    "POST /{id}/files/batch batchAgentFileOperation",
    {
      body: S.FileBatchRequestSchema,
      ok: [S.FileBatchResultSchema, "Per-path outcome"],
      errors: [400, 403, 404],
    },
    async (c) => {
      const { operation, paths, destination } = c.req.valid("json");
      const env = c.get("agentEnv");
      const dest = operation === "delete" ? "" : env.resolveBrowserPath(destination ?? "", "write");
      if (dest && (await fileInfo(env, dest)).kind !== "directory")
        throw new HttpError("Destination is not a directory.", 400);
      const result: Shared.AgentFileBatchResult = { completed: [], failed: [] };
      for (const path of paths) {
        try {
          await applyBatchOperation(env, operation, path, dest);
          result.completed.push(path);
        } catch (err) {
          result.failed.push({ path, error: errorMessage(err) });
        }
      }
      return result;
    },
  );

  return route;
}

function downloadResponse(
  c: Context,
  stream: Readable,
  contentType: string,
  filename: string,
  size?: number,
) {
  const fallback =
    filename.replaceAll(/[^\x20-\x7e]/g, "_").replaceAll(/["\\]/g, "_") || "download";
  return c.body(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, 200, {
    "content-type": contentType,
    ...(size !== undefined ? { "content-length": String(size) } : {}),
    "content-disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "cache-control": "no-store",
  });
}

async function readFileMeta(
  env: AgentExecutionEnv,
  rawPath: string,
  maxBytes: number,
  tooLargeMsg: string,
) {
  const filePath = env.resolveBrowserPath(rawPath, "read");
  const file = await fileInfo(env, filePath);
  if (file.kind !== "file") throw new HttpError("Path is not a file.", 400);
  if (file.size > maxBytes) throw new HttpError(tooLargeMsg, 413);
  return { filePath, file };
}

async function collectArchiveEntries(env: AgentExecutionEnv, roots: string[]) {
  const entries: ZipEntry[] = [];
  const visited = new Set<string>();
  let totalBytes = 0;

  const visit = async (abs: string, archiveName: string) => {
    const info = await fileInfo(env, abs);
    if (entries.length >= MAX_ARCHIVE_ENTRIES)
      throw new FileError("invalid", "Too many files to download at once.", archiveName);
    if (info.kind !== "directory") {
      if ((totalBytes += info.size) > MAX_ARCHIVE_BYTES)
        throw new FileError("invalid", "Selection is too large to download.", archiveName);
      return void entries.push({
        name: archiveName,
        mtimeMs: info.mtimeMs,
        open: () => createReadStream(abs),
      });
    }
    const canonical = unwrap(await env.canonicalPath(abs, fsCtx));
    if (visited.has(canonical)) return;
    visited.add(canonical);
    if (archiveName) entries.push({ name: archiveName, mtimeMs: info.mtimeMs });
    for (const child of unwrap(await env.listDir(abs, fsCtx))) {
      try {
        const childPath = env.resolveBrowserPath(env.toWorkspaceRelativePath(child.path), "read");
        await visit(childPath, archiveName ? `${archiveName}/${child.name}` : child.name);
      } catch (err) {
        if (!(err instanceof FileError && err.code === "permission_denied")) throw err;
      }
    }
  };
  for (const root of roots) await visit(root, root === env.hostCwd ? "" : basename(root));
  return entries;
}

async function streamUpload(body: ReadableStream<Uint8Array> | null, targetPath: string) {
  const pendingPath = `${targetPath}.upload-${Math.random().toString(36).slice(2, 10)}`;
  let received = 0;
  const limited = async function* () {
    if (!body) return;
    for await (const chunk of Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0])) {
      if ((received += (chunk as Uint8Array).length) > MAX_UPLOAD_BYTES)
        throw new FileError("invalid", "File is too large to upload.", targetPath);
      yield chunk as Uint8Array;
    }
  };
  try {
    await pipeline(Readable.from(limited()), createWriteStream(pendingPath));
    await renameFile(pendingPath, targetPath);
  } catch (err) {
    await rm(pendingPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function applyBatchOperation(
  env: AgentExecutionEnv,
  operation: Shared.AgentFileBatchCommand["operation"],
  path: string,
  destPath: string,
) {
  const sourcePath = env.resolveBrowserPath(path, "write");
  const name = basename(sourcePath);
  if (sourcePath === env.hostCwd)
    throw new FileError("invalid", "The working directory cannot be moved or deleted.", path);
  if (operation === "delete")
    return void unwrap(await env.remove(sourcePath, { recursive: true }, fsCtx));
  const rel = relative(sourcePath, destPath);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)))
    throw new FileError("invalid", `“${name}” cannot be placed inside itself.`, path);
  const targetPath = env.resolveBrowserPath(
    [env.toWorkspaceRelativePath(destPath), name].filter(Boolean).join("/"),
    "write",
  );
  if (targetPath === sourcePath) throw new FileError("invalid", `“${name}” is already here.`, path);
  if (await pathExists(env, targetPath))
    throw new FileError("invalid", `“${name}” already exists here.`, path);
  if (operation === "move") await renameFile(sourcePath, targetPath);
  else
    await cp(sourcePath, targetPath, {
      recursive: true,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
}

function agentFileContext(readVisibleAgent: ReadVisibleAgent) {
  return async (c: Context<AgentFilesEnv>, next: Next) => {
    if (c.get("agentEnv")) return void (await next());
    const agentId = c.req.param("id");
    const agent = agentId ? readVisibleAgent(c.get("user").id, agentId) : undefined;
    if (!agent) return c.json({ error: "Agent not found." }, 404);
    const env = new AgentExecutionEnv(agent);
    c.set("agent", agent);
    c.set("agentEnv", env);
    try {
      await next();
    } finally {
      await env.cleanup(fsCtx).catch(() => undefined);
    }
  };
}

const perm =
  (allowed: (p: Shared.AgentPermissions) => boolean, message: string) =>
  async (c: Context<AgentFilesEnv>, next: Next) =>
    allowed(c.get("agent").permissions) ? void (await next()) : c.json({ error: message }, 403);

const requireRead = perm((p) => p.read, "Read permission is disabled for this agent.");
const requireWrite = perm((p) => p.write, "Write permission is disabled for this agent.");
const requireWriteOrEdit = perm(
  (p) => p.write || p.edit,
  "Write permission is disabled for this agent.",
);

async function readDirectoryEntries(env: AgentExecutionEnv, dir: string, showHidden: boolean) {
  const children = unwrap(await env.listDir(dir, fsCtx));
  const visible = showHidden ? children : children.filter((e) => !e.name.startsWith("."));
  const entries = await Promise.all(
    visible.map((e) => toFileEntry(env, e.path, e.name).catch(() => undefined)),
  );
  return entries
    .filter((e): e is Shared.AgentFileEntry => !!e)
    .sort((a, b) =>
      a.type !== b.type
        ? a.type === "directory"
          ? -1
          : 1
        : a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
}

async function toFileEntry(
  env: AgentExecutionEnv,
  path: string,
  displayName?: string,
): Promise<Shared.AgentFileEntry> {
  const info = await fileInfo(env, unwrap(await env.canonicalPath(path, fsCtx)));
  const name = displayName ?? info.name;
  return {
    name,
    path: env.toWorkspaceRelativePath(path),
    type: info.kind === "directory" ? "directory" : "file",
    size: info.kind === "file" ? info.size : undefined,
    updatedAt: info.mtimeMs,
    hidden: name.startsWith("."),
  };
}

const fileInfo = (env: AgentExecutionEnv, p: string) => env.fileInfo(p, fsCtx).then(unwrap);
const pathExists = (env: AgentExecutionEnv, p: string) => env.exists(p, fsCtx).then(unwrap);

function unwrap<T>(result: Result<T, FileError>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

function fileError(c: Context, err: unknown) {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  const msg = errorMessage(err);
  const code = err instanceof FileError ? err.code : undefined;
  const status =
    code === "permission_denied"
      ? 400
      : code === "not_found" || msg.includes("ENOENT")
        ? 404
        : msg.includes("already exists") || msg.includes("EEXIST")
          ? 409
          : code === "invalid" || msg.includes("ENOTDIR") || msg.includes("EISDIR")
            ? 400
            : 500;
  return c.json({ error: msg }, status);
}
