import type { RuntimeId } from "../shared/types.ts";

/** How the server reaches a runtime: its own socket, or its command line. */
export type RuntimeConnection = { socket: string } | { runtime: RuntimeId; command: string };

/** The identity runners use; on Windows, that of the runner image's own user. */
export const hostUser = (): [uid: number, gid: number] =>
  process.platform === "win32" ? [1000, 1000] : [process.getuid!(), process.getgid!()];
