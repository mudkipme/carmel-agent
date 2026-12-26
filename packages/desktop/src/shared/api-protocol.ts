/**
 * How the page uses a server's API without a connection of its own. Bytes are
 * Base64, because every hop carries text.
 */
export type ApiCommand =
  /** Ends everything whose `id` starts with this. */
  | { type: "reset"; prefix: string }
  /** With `upload`, the body follows in chunks, one for each `pull`. */
  | {
      type: "request";
      id: string;
      method: string;
      path: string;
      headers: Record<string, string>;
      body?: string;
      upload?: boolean;
    }
  | { type: "chunk"; id: string; data: string }
  | { type: "end"; id: string }
  | { type: "abort"; id: string }
  | { type: "open"; id: string; path: string }
  | { type: "send"; id: string; data: string }
  | { type: "close"; id: string; code?: number; reason?: string };

export type ApiEvent =
  | { type: "pull"; id: string }
  | { type: "response"; id: string; status: number; headers: Record<string, string> }
  | { type: "chunk"; id: string; data: string }
  | { type: "end"; id: string }
  | { type: "error"; id: string; message: string }
  | { type: "opened"; id: string }
  | { type: "message"; id: string; data: string }
  | { type: "closed"; id: string; code: number; reason: string };
