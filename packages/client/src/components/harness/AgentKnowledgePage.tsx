import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type {
  AgentConfig,
  KnowledgeSearchResult,
  KnowledgeSourcePreview,
} from "@carmel-agent/shared";
import {
  BookOpenIcon,
  FolderIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  UnplugIcon,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { MarkdownContent } from "@/components/chat/MarkdownContent";
import { MenuBtn } from "@/components/chat/ui-kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { FieldGroup } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction, useSearchParamPatch } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { useHarnessStore } from "@/store/harness-store";
import { EmptyState, FormField, PageHeader } from "./form-primitives";
import { ResourceError, ResourceLoading } from "./ResourceFeedback";
import {
  IndexActionsMenu,
  IndexStatusBar,
  SearchModeSelect,
  type SearchMode,
} from "./RetrievalIndexPanel";

const parseIgnoreLines = (text: string) =>
  text
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);

export function AgentKnowledgePage({ agent }: { agent: AgentConfig }) {
  const { i18n } = useLingui();
  const owner = agent.ownerUserId === useHarnessStore((s) => s.activeUserId);
  const overview = useRemoteResource({
    key: `knowledge:${agent.id}`,
    load: (signal) => api.knowledge(agent.id, signal),
    topics: ["knowledge"],
  });
  const [params, patchParams] = useSearchParamPatch();
  const sourceId = params.get("source");
  const path = params.get("path");
  const fromLine = Math.max(1, Number(params.get("line")) || 1);
  const doc = useRemoteResource({
    key: `knowledge-doc:${agent.id}:${sourceId}:${path}:${fromLine}`,
    topics: ["knowledge"],
    enabled: Boolean(sourceId && path),
    load: (signal) =>
      api.readKnowledge(agent.id, { sourceId: sourceId!, path: path!, fromLine }, signal),
  });
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<SearchMode>("fast");
  const [results, setResults] = useState<KnowledgeSearchResult>();
  const [addSource, setAddSource] = useState(false);
  const searchAction = useAsyncAction();
  const mutation = useAsyncAction();

  const act = (op: () => Promise<unknown>) =>
    mutation.run(async () => {
      try {
        await op();
        await overview.refresh();
      } catch (error) {
        showError(i18n._("Knowledge action failed"), error);
      }
    });

  const data = overview.data;
  const working = Boolean(
    data && (data.status.state === "updating" || data.status.state === "embedding"),
  );

  return (
    <div className="h-full min-w-0 overflow-y-auto px-4 py-4 sm:px-6">
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <PageHeader
          title={i18n._("Knowledge")}
          icon={BookOpenIcon}
          actions={
            owner && (
              <Button variant="outline" asChild>
                <Link to={`/agents/${agent.id}/settings/knowledge`}>
                  <Trans>Knowledge settings</Trans>
                </Link>
              </Button>
            )
          }
        />
        {overview.error && <ResourceError error={overview.error} onRetry={overview.refresh} />}
        {overview.loading && <ResourceLoading label={i18n._("Loading knowledge")} />}
        {data && (
          <>
            {!data.settings.enabled ? (
              <Alert>
                <AlertTitle>
                  <Trans>Knowledge is off</Trans>
                </AlertTitle>
                <AlertDescription>
                  {owner
                    ? i18n._(
                        "Enable knowledge in settings to register searchable document sources.",
                      )
                    : i18n._("The agent owner can enable knowledge in settings.")}
                </AlertDescription>
              </Alert>
            ) : (
              <>
                <IndexStatusBar status={data.status} />
                <form
                  className="flex flex-wrap items-end gap-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void searchAction.run(async () => {
                      try {
                        setResults(await api.searchKnowledge(agent.id, { query, mode }));
                      } catch (error) {
                        showError(i18n._("Search failed"), error);
                      }
                    });
                  }}
                >
                  <FormField
                    htmlFor="knowledge-query"
                    label={<Trans>Search knowledge</Trans>}
                    className="min-w-40 flex-1"
                  >
                    <Input
                      id="knowledge-query"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder={i18n._("Search reference documents…")}
                      required
                      maxLength={2000}
                    />
                  </FormField>
                  <SearchModeSelect
                    id="knowledge-mode"
                    label={<Trans>Search mode</Trans>}
                    className="w-36"
                    value={mode}
                    onValueChange={setMode}
                  />
                  <Button type="submit" disabled={searchAction.busy || !query.trim()}>
                    <SearchIcon data-icon="inline-start" />
                    {searchAction.busy ? i18n._("Searching…") : i18n._("Search")}
                  </Button>
                </form>
                {results && (
                  <div className="flex flex-col gap-3" aria-live="polite">
                    {results.warning && (
                      <Alert>
                        <AlertTitle>
                          <Trans>Search notice</Trans>
                        </AlertTitle>
                        <AlertDescription>{results.warning}</AlertDescription>
                      </Alert>
                    )}
                    {!results.hits.length ? (
                      <EmptyState
                        title={<Trans>No matches</Trans>}
                        description={<Trans>Try another phrase or refresh the source index.</Trans>}
                      />
                    ) : (
                      results.hits.map((hit) => (
                        <Card key={`${hit.sourceId}/${hit.path}`}>
                          <CardHeader>
                            <CardTitle>
                              <Link to={hit.citation}>{hit.title}</Link>
                            </CardTitle>
                            <CardDescription>
                              {hit.sourceName} · {hit.path}
                              {hit.headingPath?.length ? ` · ${hit.headingPath.join(" › ")}` : ""}
                            </CardDescription>
                          </CardHeader>
                          <CardContent>
                            <MarkdownContent content={hit.excerpt} preserveLineBreaks={false} />
                          </CardContent>
                          <CardFooter>
                            <Button variant="outline" size="sm" asChild>
                              <Link to={hit.citation}>
                                <BookOpenIcon data-icon="inline-start" />
                                <Trans>Read source</Trans>
                              </Link>
                            </Button>
                          </CardFooter>
                        </Card>
                      ))
                    )}
                  </div>
                )}
              </>
            )}
            {sourceId && path && (
              <Card>
                <CardHeader>
                  <CardTitle>{doc.data?.title ?? i18n._("Source document")}</CardTitle>
                  <CardDescription>{path}</CardDescription>
                </CardHeader>
                <CardContent>
                  {doc.loading && <ResourceLoading label={i18n._("Loading source")} />}
                  {doc.error && <ResourceError error={doc.error} onRetry={doc.refresh} />}
                  {doc.data && (
                    <MarkdownContent content={doc.data.content} preserveLineBreaks={false} />
                  )}
                </CardContent>
                <CardFooter className="gap-2">
                  <Button
                    variant="outline"
                    onClick={() =>
                      patchParams({ source: undefined, path: undefined, line: undefined })
                    }
                  >
                    <Trans>Close source</Trans>
                  </Button>
                  {doc.data && fromLine + 100 <= doc.data.totalLines && (
                    <Button
                      variant="outline"
                      onClick={() =>
                        patchParams({ source: sourceId, path, line: String(fromLine + 100) })
                      }
                    >
                      <Trans>Next lines</Trans>
                    </Button>
                  )}
                </CardFooter>
              </Card>
            )}
            <section className="flex flex-col gap-3" aria-label={i18n._("Knowledge sources")}>
              <Dialog open={addSource} onOpenChange={(o) => !mutation.busy && setAddSource(o)}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-sm font-semibold">
                    <Trans>Sources</Trans>
                  </h2>
                  {owner && data.settings.enabled && (
                    <div className="flex items-center gap-2">
                      <DialogTrigger asChild>
                        <Button disabled={mutation.busy}>
                          <PlusIcon data-icon="inline-start" />
                          <Trans>Add source</Trans>
                        </Button>
                      </DialogTrigger>
                      <IndexActionsMenu
                        disabled={mutation.busy || working}
                        onRefresh={() => void act(() => api.refreshKnowledge(agent.id))}
                        onBuildEmbeddings={() =>
                          void act(() =>
                            api.refreshKnowledge(agent.id, true, agent.permissions.network),
                          )
                        }
                        onPrepareDeepSearch={() =>
                          void act(() =>
                            api.refreshKnowledge(agent.id, true, agent.permissions.network, true),
                          )
                        }
                      />
                    </div>
                  )}
                </div>
                {addSource && (
                  <SourceForm
                    agentId={agent.id}
                    busy={mutation.busy}
                    onCancel={() => setAddSource(false)}
                    onSave={(input) =>
                      void act(async () => {
                        await api.addKnowledgeSource(agent.id, input);
                        setAddSource(false);
                      })
                    }
                  />
                )}
              </Dialog>
              {data.sources.length ? (
                <ul className="divide-y rounded-lg border">
                  {data.sources.map((src) => (
                    <li key={src.id} className="flex items-start gap-3 p-4">
                      <FolderIcon className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        <h3 className="break-words text-sm font-medium">{src.name}</h3>
                        <p className="mt-1 break-all font-mono text-xs text-muted-foreground">
                          {src.path}
                        </p>
                        {src.description && (
                          <p className="mt-2 break-words text-sm text-muted-foreground">
                            {src.description}
                          </p>
                        )}
                        {src.ignorePatterns.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1">
                            {src.ignorePatterns.map((p) => (
                              <Badge key={p} variant="outline" className="font-mono text-xs">
                                {p}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                      {owner && (
                        <MenuBtn
                          icon={MoreHorizontalIcon}
                          label={i18n._("Source actions for {name}", { name: src.name })}
                          disabled={mutation.busy}
                          items={[
                            {
                              key: "disconnect",
                              icon: UnplugIcon,
                              label: <Trans>Disconnect source</Trans>,
                              destructive: true,
                              onSelect: () =>
                                void act(() => api.deleteKnowledgeSource(agent.id, src.id)),
                            },
                          ]}
                        />
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState
                  className="border"
                  icon={<FolderIcon />}
                  title={<Trans>No sources yet</Trans>}
                  description={
                    owner && data.settings.enabled ? (
                      <Trans>Add a Markdown directory from this agent's workspace or mounts.</Trans>
                    ) : undefined
                  }
                />
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

function SourceForm({
  agentId,
  busy,
  onCancel,
  onSave,
}: {
  agentId: string;
  busy: boolean;
  onCancel: () => void;
  onSave: (input: {
    name: string;
    path: string;
    description: string;
    ignorePatterns: string[];
  }) => void;
}) {
  const { i18n } = useLingui();
  const [draft, setDraft] = useState({ name: "", path: "", description: "", ignoreText: "" });
  const [preview, setPreview] = useState<KnowledgeSourcePreview>();
  const previewAction = useAsyncAction();

  const runPreview = () => {
    if (!draft.path.trim()) return;
    void previewAction.run(async () => {
      try {
        setPreview(
          await api.previewKnowledgeSource(agentId, {
            path: draft.path,
            ignorePatterns: parseIgnoreLines(draft.ignoreText),
          }),
        );
      } catch (error) {
        setPreview(undefined);
        showError(i18n._("Preview failed"), error);
      }
    });
  };

  return (
    <DialogContent
      className="max-h-[calc(var(--app-height)-2rem)] overflow-y-auto"
      showCloseButton={!busy}
    >
      <DialogHeader>
        <DialogTitle>
          <Trans>Add source</Trans>
        </DialogTitle>
        <DialogDescription>
          <Trans>Add a Markdown directory from this agent's workspace or mounts.</Trans>
        </DialogDescription>
      </DialogHeader>
      <form
        className="flex flex-col gap-6"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            name: draft.name,
            path: draft.path,
            description: draft.description,
            ignorePatterns: parseIgnoreLines(draft.ignoreText),
          });
        }}
      >
        <FieldGroup>
          <FormField htmlFor="source-name" label={<Trans>Name</Trans>}>
            <Input
              id="source-name"
              required
              maxLength={120}
              value={draft.name}
              onChange={(e) => setDraft((p) => ({ ...p, name: e.target.value }))}
            />
          </FormField>
          <FormField htmlFor="source-path" label={<Trans>Directory</Trans>}>
            <Input
              id="source-path"
              required
              maxLength={2000}
              value={draft.path}
              onChange={(e) => {
                setDraft((p) => ({ ...p, path: e.target.value }));
                setPreview(undefined);
              }}
              placeholder={i18n._("docs or /mounted-vault")}
            />
          </FormField>
          <FormField htmlFor="source-description" label={<Trans>Description</Trans>}>
            <Textarea
              id="source-description"
              maxLength={1000}
              value={draft.description}
              onChange={(e) => setDraft((p) => ({ ...p, description: e.target.value }))}
              placeholder={i18n._("What is this collection useful for?")}
            />
          </FormField>
          <FormField htmlFor="source-ignore" label={<Trans>Ignore patterns</Trans>}>
            <Textarea
              id="source-ignore"
              rows={3}
              value={draft.ignoreText}
              onChange={(e) => {
                setDraft((p) => ({ ...p, ignoreText: e.target.value }));
                setPreview(undefined);
              }}
              className="font-mono text-xs"
              placeholder={"drafts/**\n*.tmp"}
            />
          </FormField>
        </FieldGroup>
        {preview && (
          <div className="flex flex-col gap-2 rounded-md border p-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span>
                <Trans>
                  {preview.included} included · {preview.excluded} excluded
                </Trans>
              </span>
              {preview.truncated && (
                <Badge variant="outline">
                  <Trans>Sampled</Trans>
                </Badge>
              )}
            </div>
            {preview.samples.length > 0 && (
              <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto font-mono">
                {preview.samples.map((s) => (
                  <li key={s.path} className="flex items-center justify-between gap-2">
                    <span className="truncate">{s.path}</span>
                    <Badge
                      variant={s.included ? "secondary" : "outline"}
                      className="shrink-0 font-sans text-[11px]"
                    >
                      {s.included ? i18n._("Included") : (s.rule ?? s.reason)}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy || previewAction.busy || !draft.path.trim()}
            onClick={runPreview}
          >
            {previewAction.busy ? i18n._("Previewing…") : i18n._("Preview")}
          </Button>
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
          <Button type="submit" disabled={busy}>
            <Trans>Add source</Trans>
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
