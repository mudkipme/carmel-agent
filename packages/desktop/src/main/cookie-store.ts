import { readFileSync, writeFileSync } from "node:fs";

/** The cookies of remote servers, by environment. The page never sees them. */
export class CookieStore {
  private readonly file: string;
  private readonly cookies: Record<string, Record<string, string>>;

  constructor(file: string) {
    this.file = file;
    try {
      this.cookies = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      this.cookies = {};
    }
  }

  header(id: string) {
    return Object.entries(this.cookies[id] ?? {})
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  receive(id: string, setCookies: string[]) {
    if (!setCookies.length) return;
    const cookies = (this.cookies[id] ??= {});
    for (const setCookie of setCookies) {
      const [, name, value] = /^\s*([^=;]+)=([^;]*)/.exec(setCookie) ?? [];
      if (!name) continue;
      const maxAge = /;\s*max-age=(-?\d+)/i.exec(setCookie)?.[1];
      const expires = /;\s*expires=([^;]+)/i.exec(setCookie)?.[1];
      const expired = maxAge ? Number(maxAge) <= 0 : expires && Date.parse(expires) <= Date.now();
      if (expired) delete cookies[name];
      else cookies[name] = value!;
    }
    this.save();
  }

  remove(id: string) {
    if (!this.cookies[id]) return;
    delete this.cookies[id];
    this.save();
  }

  private save() {
    writeFileSync(this.file, JSON.stringify(this.cookies), { mode: 0o600 });
  }
}
