import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { eq } from "drizzle-orm";
import { db, sqlite } from "../db/index.ts";
import { now } from "../db/seed.ts";
import { providerConfigs } from "../db/schema.ts";
import { protectJsonSecret, protectSecret, revealJsonSecret, revealSecret } from "../security.ts";

async function withImmediateTx<T>(fn: () => Promise<T> | T): Promise<T> {
  sqlite.prepare("BEGIN IMMEDIATE").run();
  try {
    const result = await fn();
    sqlite.prepare("COMMIT").run();
    return result;
  } catch (error) {
    sqlite.prepare("ROLLBACK").run();
    throw error;
  }
}

export function createProviderConfigCredentialStore(
  providerConfig: typeof providerConfigs.$inferSelect,
  provider: string,
): CredentialStore {
  const { id } = providerConfig;
  const readCredential = (): Credential | undefined => {
    const row = db.select().from(providerConfigs).where(eq(providerConfigs.id, id)).get();
    const oauth = revealJsonSecret(row?.oauthCredential);
    const apiKey = revealSecret(row?.apiKey);
    return row?.authType === "oauth" && oauth
      ? oauth
      : apiKey
        ? { type: "api_key", key: apiKey }
        : undefined;
  };
  const writeCredential = (cred: Credential | undefined) => {
    const patch =
      cred?.type === "oauth"
        ? { authType: "oauth" as const, apiKey: null, oauthCredential: protectJsonSecret(cred) }
        : cred?.type === "api_key"
          ? { authType: "api_key" as const, apiKey: protectSecret(cred.key), oauthCredential: null }
          : { apiKey: null, oauthCredential: null };
    db.update(providerConfigs)
      .set({ ...patch, updatedAt: now() })
      .where(eq(providerConfigs.id, id))
      .run();
  };

  return {
    read: async (providerId) => (providerId === provider ? readCredential() : undefined),
    list: async (): Promise<readonly CredentialInfo[]> => {
      const cred = readCredential();
      return cred ? [{ providerId: provider, type: cred.type }] : [];
    },
    modify: async (providerId, fn) =>
      providerId !== provider
        ? undefined
        : withImmediateTx(async () => {
            const current = readCredential();
            const next = await fn(current);
            if (next !== undefined) writeCredential(next);
            return next ?? current;
          }),
    delete: async (providerId) => {
      if (providerId === provider) await withImmediateTx(() => writeCredential(undefined));
    },
  };
}
