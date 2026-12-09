import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

export const readWorkspaceDotEnv = (workingDir: string) =>
  readWorkspaceDotEnvFile(workingDir) ?? {};
export const workspaceDotEnvAvailable = (workingDir: string) =>
  readWorkspaceDotEnvFile(workingDir) !== undefined;

export function readWorkspaceDotEnvFile(workingDir: string): Record<string, string> | undefined {
  let fd: number;
  try {
    fd = openSync(
      join(workingDir, ".env"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    return undefined;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > 1024 * 1024) return undefined;
    return parseEnv(readFileSync(fd, "utf8")) as Record<string, string>;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}
