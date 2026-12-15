export function createClientId(prefix: string) {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === "function") return `${prefix}_${c.randomUUID()}`;
  if (typeof c?.getRandomValues === "function") {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${prefix}_${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return `${prefix}_${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
