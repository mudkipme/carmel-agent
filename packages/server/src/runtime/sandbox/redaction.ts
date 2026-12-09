export type SecretRedactor = { push: (chunk: string) => string; flush: () => string };
export type SecretEntry = { name: string; value: string };

const minRedactableLength = 4;
const passthrough: SecretRedactor = { push: (chunk) => chunk, flush: () => "" };

export function createSecretRedactor(secrets: readonly SecretEntry[]): SecretRedactor {
  const seen = new Set<string>();
  const entries = secrets
    .filter(
      (s) =>
        s.value.length >= minRedactableLength && !seen.has(s.value) && Boolean(seen.add(s.value)),
    )
    .sort((a, b) => b.value.length - a.value.length);
  if (!entries.length) return passthrough;

  const carry = entries[0]!.value.length - 1;
  let pending = "";
  const redact = (text: string) =>
    entries.reduce((acc, e) => acc.split(e.value).join(`[redacted:${e.name}]`), text);

  return {
    push(chunk) {
      const redacted = redact(pending + chunk);
      if (redacted.length <= carry) {
        pending = redacted;
        return "";
      }
      pending = redacted.slice(redacted.length - carry);
      return redacted.slice(0, redacted.length - carry);
    },
    flush() {
      const out = redact(pending);
      pending = "";
      return out;
    },
  };
}

export function redactText(text: string, secrets: readonly SecretEntry[]): string {
  const r = createSecretRedactor(secrets);
  return r.push(text) + r.flush();
}

export function redactValue(value: unknown, secrets: readonly SecretEntry[]): unknown {
  const r = createSecretRedactor(secrets);
  if (r === passthrough) return value;
  const redact = (s: string) => r.push(s) + r.flush();
  const walk = (v: unknown): unknown =>
    typeof v === "string"
      ? redact(v)
      : Array.isArray(v)
        ? v.map(walk)
        : v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, item]) => [redact(k), walk(item)]))
          : v;
  return walk(value);
}
