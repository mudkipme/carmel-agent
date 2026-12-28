import { createHash } from "node:crypto";
import {
  DEFAULT_OLLAMA_BASE_URL,
  knowledgeEmbeddingInputSchema,
  OLLAMA_PROVIDER,
  type KnowledgeEmbedding,
  type KnowledgeEmbeddingInput,
} from "@carmel-agent/shared";
import { db } from "../db/index.ts";
import { homeMemorySettings, knowledgeConfigs, knowledgeEmbeddingConfig } from "../db/schema.ts";
import { errorMessage, HttpError } from "../errors.ts";
import { protectSecret, revealSecret } from "../security.ts";
import { deleteRows, findOne, updateRows } from "../services/db-helpers.ts";
import { CHUNKING_VERSION } from "./chunks.ts";

const REQUEST_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 60_000;

/** `key` identifies the vector space: vectors with different keys are not comparable. */
export type EmbeddingEndpoint = { baseUrl: string; model: string; apiKey?: string; key: string };

export class EmbeddingError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
  /** The endpoint refused this input, for example because it is too long for the model. */
  get rejectedInput() {
    return this.status === 400 || this.status === 413 || this.status === 422;
  }
}

const readRow = () => findOne(knowledgeEmbeddingConfig, undefined);
const embeddingKey = (baseUrl: string, model: string) =>
  createHash("sha256")
    .update(JSON.stringify([baseUrl, model, CHUNKING_VERSION]))
    .digest("hex")
    .slice(0, 16);

export function embeddingEndpoint(): EmbeddingEndpoint | undefined {
  const row = readRow();
  return (
    row && {
      baseUrl: row.baseUrl,
      model: row.model,
      apiKey: revealSecret(row.apiKey),
      key: embeddingKey(row.baseUrl, row.model),
    }
  );
}

export const embeddingModel = () => readRow()?.model ?? null;

export function readKnowledgeEmbedding(): KnowledgeEmbedding {
  const row = readRow();
  return {
    endpoint: row
      ? {
          provider: row.provider,
          baseUrl: row.baseUrl,
          model: row.model,
          hasApiKey: Boolean(row.apiKey),
        }
      : null,
  };
}

function normalizeBaseUrl({ provider, baseUrl }: KnowledgeEmbeddingInput) {
  const ollama = provider === OLLAMA_PROVIDER;
  let url: URL;
  try {
    url = new URL(baseUrl || (ollama ? DEFAULT_OLLAMA_BASE_URL : ""));
  } catch {
    throw new HttpError("Enter the base URL of the embedding endpoint.", 400);
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password)
    throw new HttpError("Use an http or https base URL without credentials.", 400);
  url.search = "";
  url.hash = "";
  let path = url.pathname.replace(/\/+$/, "").replace(/\/embeddings$/, "");
  if (ollama && !path.endsWith("/v1")) path += "/v1";
  return `${url.origin}${path}`;
}

/** Everything that was indexed for another endpoint needs new embeddings. */
function reindexAll() {
  updateRows(knowledgeConfigs, { dirty: true }, undefined);
  updateRows(homeMemorySettings, { indexDirty: true }, undefined);
}

export async function saveKnowledgeEmbedding(input: unknown): Promise<KnowledgeEmbedding> {
  const value = knowledgeEmbeddingInputSchema.parse(input);
  const baseUrl = normalizeBaseUrl(value);
  const current = readRow();
  // A saved key is only ever sent to the server it was entered for.
  const saved = current?.baseUrl === baseUrl ? revealSecret(current.apiKey) : undefined;
  const apiKey = value.apiKey === undefined ? saved : value.apiKey || undefined;
  const { model, provider } = value;
  try {
    await requestEmbeddings({ baseUrl, model, apiKey }, ["Carmel Agent"], PROBE_TIMEOUT_MS);
  } catch (error) {
    throw new HttpError(errorMessage(error), 400);
  }
  const fields = { provider, baseUrl, model, apiKey: protectSecret(apiKey), updatedAt: Date.now() };
  db.transaction(() => {
    db.insert(knowledgeEmbeddingConfig)
      .values({ id: 1, ...fields })
      .onConflictDoUpdate({ target: knowledgeEmbeddingConfig.id, set: fields })
      .run();
    reindexAll();
  });
  return readKnowledgeEmbedding();
}

export function removeKnowledgeEmbedding(): KnowledgeEmbedding {
  db.transaction(() => {
    deleteRows(knowledgeEmbeddingConfig, undefined);
    reindexAll();
  });
  return readKnowledgeEmbedding();
}

/** Returns one unit-length vector per text. */
async function requestEmbeddings(
  { baseUrl, model, apiKey }: Omit<EmbeddingEndpoint, "key">,
  input: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Float32Array[]> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let body: unknown;
  try {
    const response = await fetch(`${baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model, input }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      const detail = (await response.text()).replace(/\s+/gu, " ").trim().slice(0, 300);
      throw new EmbeddingError(
        `The embedding endpoint returned ${response.status}.${detail ? ` ${detail}` : ""}`,
        response.status,
      );
    }
    body = await response.json();
  } catch (error) {
    if (error instanceof EmbeddingError) throw error;
    signal?.throwIfAborted();
    if (timeout.aborted)
      throw new EmbeddingError("The embedding endpoint did not respond in time.");
    if (error instanceof SyntaxError)
      throw new EmbeddingError("The embedding endpoint did not return JSON.");
    throw new EmbeddingError(`Could not connect to ${new URL(baseUrl).origin}.`);
  }
  const data = (body as { data?: Array<{ index?: number; embedding?: unknown }> } | null)?.data;
  const vectors: Float32Array[] = [];
  if (Array.isArray(data))
    data.forEach((item, i) => {
      const vector = unitVector(item?.embedding);
      if (vector) vectors[item.index ?? i] = vector;
    });
  if (input.some((_, i) => vectors[i]?.length !== vectors[0]?.length || !vectors[i]))
    throw new EmbeddingError("The embedding endpoint returned an unexpected response.");
  return vectors;
}

function unitVector(value: unknown) {
  if (!Array.isArray(value) || !value.length) return undefined;
  const norm = Math.hypot(...(value as number[]));
  return Number.isFinite(norm) && norm > 0
    ? Float32Array.from(value as number[], (n) => n / norm)
    : undefined;
}

export const embedQuery = async (
  endpoint: EmbeddingEndpoint,
  query: string,
  signal?: AbortSignal,
) => (await requestEmbeddings(endpoint, [query], PROBE_TIMEOUT_MS, signal))[0]!;

// Agents take turns batch by batch, so a large source cannot hold up the others
// and a local model is not flooded with parallel requests.
let queue: Promise<unknown> = Promise.resolve();

export function embedDocuments(endpoint: EmbeddingEndpoint, input: string[], signal: AbortSignal) {
  const result = queue.then(() => {
    signal.throwIfAborted();
    return requestEmbeddings(endpoint, input, REQUEST_TIMEOUT_MS, signal);
  });
  queue = result.catch(() => {});
  return result;
}
