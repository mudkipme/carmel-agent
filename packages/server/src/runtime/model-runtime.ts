import { createHash } from "node:crypto";
import {
  InMemoryCredentialStore,
  isModelType,
  type AnyModel,
  type Api,
  type CredentialStore,
  type Model,
  type ModelsStore,
} from "@earendil-works/pi-ai";
import { registerLazyBedrockProvider } from "@earendil-works/pi-ai/lazy-bedrock-provider";
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth";
import { PI_ATTRIBUTION, type ClientIdentity } from "@earendil-works/pi-ai/utils/identity";
import { ModelRuntime, type CreateModelRuntimeOptions } from "@earendil-works/pi-coding-agent";
import { modelCatalogStore } from "./model-store.ts";

// Pi hides these Node-only imports from bundlers unless they are registered.
registerLazyBedrockProvider();
registerLazyOAuthFlows();

type CarmelModelRuntimeOptions = Pick<
  CreateModelRuntimeOptions,
  "allowModelNetwork" | "catalogBaseUrl" | "modelRefreshTimeoutMs" | "refreshOnCreate"
> & { modelsStore?: ModelsStore; personalizedCatalogScope?: string };

export function piClientIdentity(): ClientIdentity {
  const v = process.env.PI_TELEMETRY;
  return {
    attribution:
      v === undefined || ["1", "true", "yes"].includes(v.toLowerCase()) ? PI_ATTRIBUTION : null,
  };
}

export async function createCarmelModelRuntime(
  credentials: CredentialStore = new InMemoryCredentialStore(),
  options: CarmelModelRuntimeOptions = {},
) {
  const store = options.modelsStore ?? modelCatalogStore;
  const credential = await credentials.read("openrouter");
  const personalizedKey = credential
    ? `openrouter:${createHash("sha256")
        .update(JSON.stringify([options.personalizedCatalogScope ?? "", credential]))
        .digest("hex")}`
    : undefined;
  const scoped = <T>(provider: string, fn: (key: string) => Promise<T>, empty: T) => {
    const key = provider === "openrouter" ? personalizedKey : provider;
    return key ? fn(key) : Promise.resolve(empty);
  };
  return ModelRuntime.create({
    credentials,
    modelsPath: null,
    modelsStore: {
      read: (p, op) => scoped(p, (k) => store.read(k, op), undefined),
      write: (p, entry, op) => scoped(p, (k) => store.write(k, entry, op), undefined),
      delete: (p, op) => scoped(p, (k) => store.delete(k, op), undefined),
    },
    refreshOnCreate: options.refreshOnCreate,
    allowModelNetwork: options.allowModelNetwork ?? false,
    catalogBaseUrl: options.catalogBaseUrl,
    modelRefreshTimeoutMs: options.modelRefreshTimeoutMs,
  });
}

export function bindResolvedModel(runtime: ModelRuntime, model: Model<Api>): ModelRuntime {
  const isBound = (p: string, id: string) => p === model.provider && id === model.id;
  const replace = <T extends AnyModel>(models: readonly T[]): T[] =>
    models.map((c) =>
      isModelType(c, "chat") && isBound(c.provider, c.id) ? (model as unknown as T) : c,
    );
  const overrides: Partial<ModelRuntime> = {
    getModel: (p, id) => (isBound(p, id) ? model : runtime.getModel(p, id)),
    getPhysicalModel: (p, id) => (isBound(p, id) ? model : runtime.getPhysicalModel(p, id)),
    getModelOfType: ((type, p, id) =>
      type === "chat" && isBound(p, id)
        ? model
        : runtime.getModelOfType(type, p, id)) as ModelRuntime["getModelOfType"],
    getModelsOfType: ((type, p) =>
      replace(runtime.getModelsOfType(type, p))) as ModelRuntime["getModelsOfType"],
    getAvailableOfType: (async (type, p, opts) =>
      replace(
        await runtime.getAvailableOfType(type, p, opts),
      )) as ModelRuntime["getAvailableOfType"],
    getAllModels: (p) => replace(runtime.getAllModels(p)),
    getAllAvailable: async (p, opts) => replace(await runtime.getAllAvailable(p, opts)),
    getModels: (p) => replace(runtime.getModels(p)),
    getAvailable: async (p, opts) => replace(await runtime.getAvailable(p, opts)),
    getAvailableSnapshot: () => replace(runtime.getAvailableSnapshot()),
  };
  return new Proxy(runtime, {
    get(target, prop) {
      if (Object.hasOwn(overrides, prop)) return overrides[prop as keyof ModelRuntime];
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
