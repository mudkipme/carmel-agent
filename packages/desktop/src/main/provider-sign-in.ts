import { BrowserWindow } from "electrobun/main";
import { createHash, randomBytes } from "node:crypto";
import type { ProviderSignIn } from "../shared/types.ts";

/** The server's sign-in flow for native apps ends at this address. */
const callback = "carmel-agent://auth/callback";

/** Shows the identity provider's pages in a window of their own. */
export function signInWithProvider(serverOrigin: string, title: string) {
  const codeVerifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return new Promise<ProviderSignIn>((resolve) => {
    const window = new BrowserWindow({
      title,
      url: `${serverOrigin}/api/auth/oidc/login?code_challenge=${challenge}`,
      frame: { width: 520, height: 720 },
      sandbox: true,
      navigationRules: JSON.stringify([`^${callback}*`]),
    });
    window.webview.on("will-navigate", (event) => {
      const url = navigationUrl(event);
      // The server falls back to its own page when it no longer knows this sign-in.
      if (!url?.startsWith(callback) && !url?.startsWith(`${serverOrigin}/?`)) return;
      const { searchParams } = new URL(url);
      const code = searchParams.get("code");
      resolve(
        code ? { code, codeVerifier } : { error: searchParams.get("auth_error") ?? "failed" },
      );
      window.close();
    });
    window.on("close", () => resolve({}));
  });
}

function navigationUrl(event: unknown) {
  const { detail } = (event as { data: { detail: string | { url?: string } } }).data;
  if (typeof detail !== "string") return detail.url;
  try {
    return (JSON.parse(detail) as { url?: string }).url;
  } catch {
    return detail;
  }
}
