import { closeSync, constants, lstatSync, mkdirSync, openSync, statSync } from "node:fs";
import nativePath, { isAbsolute, join, posix, resolve, sep } from "node:path";
import type { AgentMount } from "@carmel-agent/shared";
import { containerHome, containerWorkspace } from "./environment.ts";

export type MountDirectory = { source: string; target: string; readOnly?: boolean };
export type PathMapping = { containerPath: string; hostPath: string };
export type EnvironmentMount = PathMapping & { readOnly: boolean };

export function relativeInside(
  root: string,
  target: string,
  mode: "native" | "posix" = "native",
): string | undefined {
  const api = mode === "posix" ? posix : nativePath;
  const rel = api.relative(api.resolve(root), api.resolve(target));
  return rel === ".." || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel) ? undefined : rel;
}

export const isInsideRoot = (root: string, target: string, mode: "native" | "posix" = "native") =>
  relativeInside(root, target, mode) !== undefined;

export function normalizeMountEntries(mounts: readonly AgentMount[]): MountDirectory[] {
  return mounts.flatMap((m) => {
    const source = m.source?.trim();
    return source
      ? [{ source, target: m.target?.trim() || defaultTarget(source), readOnly: m.readOnly }]
      : [];
  });
}

/** `C:\notes` has no place in a container, so it appears where WSL users expect it. */
export const defaultTarget = (source: string) =>
  source.replace(
    /^([A-Za-z]):[\\/].*/,
    (path, drive: string) => `/mnt/${drive.toLowerCase()}${path.slice(2).replaceAll("\\", "/")}`,
  );

// Libraries resolve `/workspace` to `C:\workspace` on Windows before it gets here.
export const asContainerPath = (path: string) =>
  process.platform === "win32"
    ? path.replace(/^[A-Za-z]:(?=[\\/])/, "").replaceAll(sep, "/")
    : path;

export function buildEnvironmentMounts(
  workspaceDir: string,
  tmpDir: string,
  homeDir: string,
  mounts: readonly AgentMount[],
): EnvironmentMount[] {
  return [
    { containerPath: containerWorkspace, hostPath: resolve(workspaceDir), readOnly: false },
    { containerPath: "/tmp", hostPath: resolve(tmpDir), readOnly: false },
    { containerPath: containerHome, hostPath: resolve(homeDir), readOnly: false },
    ...normalizeMountEntries(mounts).map((m) => ({
      containerPath: posix.resolve(m.target),
      hostPath: resolve(m.source),
      readOnly: Boolean(m.readOnly),
    })),
  ];
}

export function remapContainerPath(filePath: string, mappings: readonly PathMapping[]): string {
  const path = asContainerPath(filePath);
  if (!posix.isAbsolute(path)) return filePath;
  for (const { containerPath, hostPath } of mappings) {
    const child = relativeInside(containerPath, path, "posix");
    if (child !== undefined) return resolve(hostPath, child);
  }
  return filePath;
}

export function remapHostPath(filePath: string, mappings: readonly PathMapping[]): string {
  if (!isAbsolute(filePath)) return filePath;
  for (const { containerPath, hostPath } of mappings) {
    const child = relativeInside(hostPath, filePath);
    if (child !== undefined) return posix.join(containerPath, child.replaceAll(sep, "/"));
  }
  return filePath;
}

// Create nested bind targets as the server user via /proc/self/fd without following symlinks.
export function prepareNestedMountpoints(
  mounts: MountDirectory[],
  byDescriptor = process.platform === "linux",
) {
  const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  for (const mount of mounts) {
    const parent = mounts
      .filter(
        (other) => other !== mount && Boolean(relativeInside(other.target, mount.target, "posix")),
      )
      .sort((a, b) => b.target.length - a.target.length)[0];
    if (!parent) continue;
    const parts = posix.relative(parent.target, mount.target).split("/");
    let fd: number | undefined;
    try {
      if (!byDescriptor) {
        prepareMountpointByPath(parent, parts, mount.source);
        continue;
      }
      fd = openSync(parent.source, dirFlags);
      for (const [index, part] of parts.entries()) {
        const child = `/proc/self/fd/${fd}/${part}`;
        if (index === parts.length - 1 && !statSync(mount.source).isDirectory()) {
          const flags =
            constants.O_RDONLY |
            constants.O_NOFOLLOW |
            constants.O_NONBLOCK |
            (parent.readOnly ? 0 : constants.O_CREAT);
          closeSync(openSync(child, flags, 0o644));
        } else {
          if (!parent.readOnly) {
            try {
              mkdirSync(child);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
          }
          const next = openSync(child, dirFlags);
          closeSync(fd);
          fd = next;
        }
      }
    } catch (error) {
      throw new Error(
        `Cannot prepare nested sandbox mount ${mount.target}. Its sources must be accessible to the server and its parent directories writable, without symlinks.`,
        { cause: error },
      );
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

function prepareMountpointByPath(parent: MountDirectory, parts: string[], source: string) {
  const sourceIsDirectory = statSync(source).isDirectory();
  let path = parent.source;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const isDirectory = index < parts.length - 1 || sourceIsDirectory;
    if (!parent.readOnly && !lstatSync(path, { throwIfNoEntry: false })) {
      if (isDirectory) mkdirSync(path);
      else closeSync(openSync(path, "wx", 0o644));
    }
    const info = lstatSync(path);
    if (isDirectory ? !info.isDirectory() : !info.isFile())
      throw new Error(`${path} cannot be a mount target.`);
  }
}
