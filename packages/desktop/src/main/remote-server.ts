import { DesktopError } from "./errors.ts";

export function parseServerUrl(input: string) {
  const text = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new DesktopError("invalid-url");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname)
    throw new DesktopError("invalid-url");
  return url.origin;
}

/** `other` answers HTTP but not like Carmel Agent; an authenticating proxy does that too. */
export async function probeServer(origin: string): Promise<"carmel" | "other" | "unreachable"> {
  try {
    const response = await fetch(`${origin}/api/auth/status`, {
      signal: AbortSignal.timeout(10_000),
    });
    const status = (await response.json().catch(() => undefined)) as
      | { needsSetup?: unknown }
      | undefined;
    return typeof status?.needsSetup === "boolean" ? "carmel" : "other";
  } catch {
    return "unreachable";
  }
}
