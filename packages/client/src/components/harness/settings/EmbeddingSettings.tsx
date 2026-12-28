import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { toast } from "sonner";
import {
  defaultBaseUrlForProvider,
  type KnowledgeEmbedding,
  type KnowledgeEmbeddingProvider,
} from "@carmel-agent/shared";
import { ResourceError, ResourceLoading } from "@/components/harness/ResourceFeedback";
import { Button } from "@/components/ui/button";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { FieldList } from "./FieldList";

type Endpoint = NonNullable<KnowledgeEmbedding["endpoint"]>;

export function EmbeddingSettings() {
  const { i18n } = useLingui();
  const embedding = useRemoteResource({
    key: "knowledge-embedding",
    topics: ["knowledge"],
    load: (signal) => api.knowledgeEmbedding(signal),
  });
  const endpoint = embedding.data?.endpoint;
  return (
    <section className="grid gap-4">
      <p className="text-sm text-muted-foreground">
        <Trans>
          Adds semantic search to Knowledge and Home memory. Indexed text is sent to this endpoint.
        </Trans>
      </p>
      {embedding.error ? (
        <ResourceError error={embedding.error} onRetry={embedding.refresh} />
      ) : null}
      {embedding.loading ? <ResourceLoading label={i18n._("Loading embedding settings")} /> : null}
      {embedding.data ? (
        <EmbeddingForm
          key={JSON.stringify(endpoint)}
          endpoint={endpoint ?? null}
          onChanged={embedding.refresh}
        />
      ) : null}
    </section>
  );
}

function EmbeddingForm({
  endpoint,
  onChanged,
}: {
  endpoint: Endpoint | null;
  onChanged: () => Promise<unknown> | void;
}) {
  const { i18n } = useLingui();
  const action = useAsyncAction();
  const [draft, setDraft] = useState({
    provider: endpoint?.provider ?? ("openai-compatible" as KnowledgeEmbeddingProvider),
    baseUrl: endpoint?.baseUrl ?? "",
    model: endpoint?.model ?? "",
    apiKey: "",
  });
  const patch = (next: Partial<typeof draft>) => setDraft((cur) => ({ ...cur, ...next }));
  const run = (operation: () => Promise<unknown>, done: string, failed: string) =>
    void action.run(async () => {
      try {
        await operation();
        await onChanged();
        toast.success(done);
      } catch (error) {
        showError(failed, error);
      }
    });

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        const { apiKey, ...rest } = draft;
        run(
          () => api.saveKnowledgeEmbedding({ ...rest, ...(apiKey ? { apiKey } : {}) }),
          i18n._("Embedding endpoint saved."),
          i18n._("Unable to save the embedding endpoint"),
        );
      }}
    >
      <FieldList
        state={[draft, patch]}
        fields={[
          {
            as: "select",
            id: "embedding-provider",
            label: <Trans>Provider</Trans>,
            value: draft.provider,
            options: [
              { value: "openai-compatible", label: <Trans>OpenAI-compatible</Trans> },
              { value: "ollama", label: "Ollama" },
            ],
            onChange: ((provider: KnowledgeEmbeddingProvider) =>
              patch({ provider, baseUrl: defaultBaseUrlForProvider(provider) })) as (
              v: never,
            ) => void,
          },
          {
            id: "embedding-base-url",
            name: "baseUrl",
            label: <Trans>Base URL</Trans>,
            type: "url",
            required: true,
            placeholder: "https://api.openai.com/v1",
          },
          {
            id: "embedding-model",
            name: "model",
            label: <Trans>Embedding model</Trans>,
            required: true,
            placeholder: draft.provider === "ollama" ? "embeddinggemma" : "text-embedding-3-small",
          },
          {
            id: "embedding-api-key",
            name: "apiKey",
            label: <Trans>API key</Trans>,
            type: "password",
            autoComplete: "off",
            placeholder: endpoint?.hasApiKey
              ? i18n._("Saved · enter a new key to replace it")
              : i18n._("Optional"),
          },
        ]}
      />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={action.busy}>
          {action.busy ? i18n._("Checking…") : i18n._("Save")}
        </Button>
        {endpoint ? (
          <Button
            type="button"
            variant="outline"
            disabled={action.busy}
            onClick={() =>
              run(
                api.removeKnowledgeEmbedding,
                i18n._("Embedding endpoint removed."),
                i18n._("Unable to remove the embedding endpoint"),
              )
            }
          >
            <Trans>Remove</Trans>
          </Button>
        ) : null}
      </div>
    </form>
  );
}
