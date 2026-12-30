import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { builtinModels, builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { OAuthLoginFlowState, OAuthProviderSummary } from "@carmel-agent/shared";
import { createProviderConfigCredentialStore } from "./auth-storage.ts";
import type { providerConfigs } from "../db/schema.ts";
import { errorMessage } from "../errors.ts";

type ProviderConfigRecord = typeof providerConfigs.$inferSelect;
type PendingInput = { resolve: (value: string) => void; reject: (error: Error) => void };
type OAuthFlow = OAuthLoginFlowState & { userId: string; pendingInput?: PendingInput };

const flows = new Map<string, OAuthFlow>();
const flowTtlMs = 15 * 60 * 1000;
const flowRetentionMs = 5 * 60 * 1000;

export function listOAuthProviders(): OAuthProviderSummary[] {
  return builtinProviders().flatMap((p) =>
    p.auth.oauth ? [{ id: p.id, name: p.auth.oauth.name }] : [],
  );
}

export async function startOAuthLoginFlow(userId: string, providerConfig: ProviderConfigRecord) {
  const provider = builtinProviders().find((c) => c.id === providerConfig.provider);
  if (!provider?.auth.oauth)
    throw new Error(`Provider ${providerConfig.provider} does not support OAuth login.`);
  const flow: OAuthFlow = {
    id: `oauth_flow_${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`}`,
    userId,
    providerConfigId: providerConfig.id,
    provider: provider.id,
    providerName: provider.auth.oauth.name,
    status: "pending",
  };
  flows.set(flow.id, flow);
  setTimeout(() => {
    const cur = flows.get(flow.id);
    if (!cur || cur.status === "success" || cur.status === "error") return;
    cur.pendingInput?.reject(new Error("OAuth login expired."));
    cur.status = "error";
    cur.error = "OAuth login expired.";
    scheduleFlowCleanup(cur);
  }, flowTtlMs).unref?.();

  void runOAuthLoginFlow(flow, providerConfig);
  await new Promise<void>((resolve) => {
    const startedAt = Date.now();
    const interval = setInterval(() => {
      if (flow.status !== "pending" || Date.now() - startedAt > 30000) {
        clearInterval(interval);
        resolve();
      }
    }, 50);
  });
  return serializeFlow(flow);
}

export function readOAuthLoginFlow(userId: string, flowId: string) {
  const flow = flows.get(flowId);
  return flow?.userId === userId ? serializeFlow(flow) : undefined;
}

export function submitOAuthLoginFlowInput(userId: string, flowId: string, value: string) {
  const flow = flows.get(flowId);
  if (!flow || flow.userId !== userId) return undefined;
  if (!flow.pendingInput) throw new Error("OAuth login is not waiting for input.");
  const pending = flow.pendingInput;
  flow.pendingInput = undefined;
  flow.prompt = undefined;
  pending.resolve(value);
  return serializeFlow(flow);
}

async function runOAuthLoginFlow(flow: OAuthFlow, providerConfig: ProviderConfigRecord) {
  try {
    const credentials = createProviderConfigCredentialStore(
      providerConfig,
      providerConfig.provider,
    );
    await builtinModels({ credentials }).login(providerConfig.provider, "oauth", {
      notify: (event) => notifyOAuthFlow(flow, event),
      prompt: (prompt) => promptOAuthFlow(flow, prompt),
    });
    flow.status = "success";
    flow.prompt = undefined;
    flow.progress = "OAuth login completed.";
  } catch (error) {
    flow.status = "error";
    flow.error = errorMessage(error);
  } finally {
    flow.pendingInput = undefined;
    scheduleFlowCleanup(flow);
  }
}

function scheduleFlowCleanup(flow: OAuthFlow) {
  setTimeout(() => {
    if (flows.get(flow.id) === flow) flows.delete(flow.id);
  }, flowRetentionMs).unref?.();
}

function notifyOAuthFlow(flow: OAuthFlow, event: AuthEvent) {
  if (event.type === "auth_url") {
    flow.status = "auth";
    flow.auth = { url: event.url, instructions: event.instructions };
  } else if (event.type === "device_code") {
    flow.status = "auth";
    flow.auth = {
      url: event.verificationUriComplete ?? event.verificationUri,
      instructions: [
        `Enter code: ${event.userCode}`,
        event.expiresInSeconds
          ? `This code expires in ${event.expiresInSeconds} seconds.`
          : undefined,
      ]
        .filter(Boolean)
        .join(" "),
    };
  } else if (event.type === "progress") {
    flow.progress = event.message;
  } else if (event.type === "info") {
    flow.progress = event.message;
    const link = event.links?.[0];
    if (link) {
      flow.status = "auth";
      flow.auth = { url: link.url, instructions: event.message };
    }
  }
}

function promptOAuthFlow(flow: OAuthFlow, prompt: AuthPrompt) {
  flow.status = "input";
  flow.prompt =
    prompt.type === "select"
      ? {
          kind: "select",
          message: prompt.message,
          options: [...prompt.options],
          default: prompt.default,
        }
      : {
          kind: prompt.type === "manual_code" ? "manual_code" : "prompt",
          message: prompt.message,
          placeholder: prompt.placeholder,
          allowEmpty: false,
        };
  const signal = prompt.signal;
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      if (flow.pendingInput === pendingInput) {
        flow.pendingInput = undefined;
        flow.prompt = undefined;
      }
      reject(
        signal?.reason instanceof Error ? signal.reason : new Error("OAuth prompt cancelled."),
      );
    };
    const pendingInput: PendingInput = {
      resolve: (value) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      reject: (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    };
    flow.pendingInput = pendingInput;
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function serializeFlow(flow: OAuthFlow): OAuthLoginFlowState {
  const { userId: _u, pendingInput: _p, ...state } = flow;
  return state;
}
