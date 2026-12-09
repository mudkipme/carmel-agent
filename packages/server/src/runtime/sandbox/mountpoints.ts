import { closeSync, constants, mkdirSync, openSync, statSync } from "node:fs";
import nativePath, { isAbsolute, posix, resolve } from "node:path";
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
    return source ? [{ source, target: m.target?.trim() || source, readOnly: m.readOnly }] : [];
  });
}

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
      containerPath: resolve(m.target),
      hostPath: resolve(m.source),
      readOnly: Boolean(m.readOnly),
    })),
  ];
}

export function remapContainerPath(filePath: string, mappings: readonly PathMapping[]): string {
  if (!isAbsolute(filePath)) return filePath;
  const normalized = resolve(filePath);
  for (const { containerPath, hostPath } of mappings) {
    const child = relativeInside(containerPath, normalized);
    if (child !== undefined) return child ? resolve(hostPath, child) : resolve(hostPath);
  }
  return filePath;
}

// Create nested bind targets as the server user via /proc/self/fd without following symlinks.
export function prepareNestedMountpoints(mounts: MountDirectory[]) {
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
