import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { HomeMemory, HomeMemoryMode, HomeMemoryRevision } from "@carmel-agent/shared";
import { BrainIcon, PinIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { ActionBtn, Segmented } from "@/components/chat/ui-kit";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { confirmAction } from "@/lib/action-dialogs";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { formatRelativeTime } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import { EmptyState, FormField } from "./form-primitives";
import { ResourceError, ResourceLoading } from "./ResourceFeedback";
import { RetrievalIndexPanel, SearchModeSelect, type SearchMode } from "./RetrievalIndexPanel";

type MemoryDraft = {
  editing?: HomeMemory;
  title: string;
  content: string;
  scope: string;
  aliases: string;
  kind: HomeMemory["kind"];
  placement: HomeMemory["placement"];
  aboutUser: boolean;
  expiry: string;
};

const draftFromNote = (note?: HomeMemory): MemoryDraft => {
  const date = note?.expiresAt ? new Date(note.expiresAt) : null;
  return {
    editing: note,
    title: note?.title ?? "",
    content: note?.content ?? "",
    scope: note?.scope ?? "",
    aliases: note?.aliases.join(", ") ?? "",
    kind: note?.kind ?? "fact",
    placement: note?.placement ?? "topic",
    aboutUser: Boolean(note?.aboutUser),
    expiry: date
      ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
      : "",
  };
};

export function HomeMemoryPanel({ agentId }: { agentId: string }) {
  const { i18n } = useLingui();
  const userId = useHarnessStore((s) => s.activeUserId);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [searchMode, setSearchMode] = useState<SearchMode>("fast");
  const [draft, setDraft] = useState<MemoryDraft | null>(null);
  const [history, setHistory] = useState<{ note: HomeMemory; rows: HomeMemoryRevision[] }>();
  const { busy, run } = useAsyncAction();
  const [mountedAt] = useState(() => Date.now());
  const notifiedAt = useRef(mountedAt);

  const { data: noticeData, refresh: refreshNotices } = useRemoteResource({
    key: `home-memory-notices:${userId}:${agentId}`,
    topics: ["homes"],
    load: (signal) => api.homeMemory(agentId, "", 0, signal),
  });
  const overview = useRemoteResource({
    key: `home-memory:${userId}:${agentId}:${query}:${offset}`,
    enabled: open,
    topics: ["homes"],
    load: (signal) => api.homeMemory(agentId, query, offset, signal),
  });
  const search = useRemoteResource({
    key: `home-memory-search:${userId}:${agentId}:${query}:${searchMode}`,
    enabled: open && Boolean(query.trim()) && searchMode !== "fast",
    topics: ["homes"],
    load: (signal) => api.searchHomeMemory(agentId, { query, mode: searchMode }, signal),
  });

  const act = (op: () => Promise<unknown>) =>
    run(async () => {
      try {
        await op();
        await Promise.all([overview.refresh(), refreshNotices(), search.refresh()]);
      } catch (error) {
        showError(i18n._("Memory action failed"), error);
      }
    });

  useEffect(() => {
    const data = noticeData;
    if (!data?.lastCaptureAt || data.lastCaptureAt <= notifiedAt.current) return;
    const notes = data.memories.filter(
      (n) => n.origin === "automatic" && n.updatedAt > notifiedAt.current,
    );
    notifiedAt.current = data.lastCaptureAt;
    if (!notes.length) return;
    toast(
      i18n._("Remembered {count, plural, one {# detail} other {# details}}", {
        count: notes.length,
      }),
      {
        id: `home-memory:${userId}:${agentId}:${data.lastCaptureAt}`,
        action: { label: i18n._("Review"), onClick: () => setOpen(true) },
        cancel: {
          label: i18n._("Undo"),
          onClick: () => {
            void Promise.all(
              notes.map(async (note) => {
                if (note.revision === 1)
                  await api.forgetHomeMemory(agentId, note.id, note.revision);
                else {
                  const prev = (await api.homeMemoryHistory(agentId, note.id)).find(
                    (i) => i.revision === note.revision - 1,
                  );
                  if (prev)
                    await api.restoreHomeMemory(agentId, note.id, prev.revision, note.revision);
                }
              }),
            )
              .then(() => refreshNotices())
              .catch((e) => showError(i18n._("Memory action failed"), e));
          },
        },
      },
    );
  }, [noticeData, agentId, userId, i18n, refreshNotices]);

  const data = overview.data;
  const memories =
    searchMode !== "fast" && query.trim() ? (search.data?.memories ?? []) : (data?.memories ?? []);
  const patch = (p: Partial<MemoryDraft>) => setDraft((prev) => (prev ? { ...prev, ...p } : prev));

  useEffect(() => {
    if (data && history && !data.memories.some((n) => n.id === history.note.id))
      setHistory(undefined);
  }, [data, history]);

  const renderCard = (note: HomeMemory, sharedOnly = false) => {
    const actions: Array<{ key: string; label: ReactNode; onClick: () => void }> = [
      ...(!sharedOnly
        ? [
            {
              key: "pin",
              label: note.pinned ? <Trans>Unpin</Trans> : <Trans>Pin</Trans>,
              onClick: () =>
                void act(() =>
                  api.editHomeMemory(agentId, note.id, {
                    expectedRevision: note.revision,
                    pinned: !note.pinned,
                  }),
                ),
            },
            {
              key: "edit",
              label: <Trans>Edit</Trans>,
              onClick: () => {
                setDraft(draftFromNote(note));
                setHistory(undefined);
              },
            },
            ...(!note.pinned
              ? [
                  {
                    key: "placement",
                    label:
                      note.placement === "core" ? (
                        <Trans>Move to topics</Trans>
                      ) : (
                        <Trans>Use as core</Trans>
                      ),
                    onClick: () =>
                      void act(() =>
                        api.editHomeMemory(agentId, note.id, {
                          expectedRevision: note.revision,
                          placement: note.placement === "core" ? "topic" : "core",
                        }),
                      ),
                  },
                ]
              : []),
            {
              key: "history",
              label: <Trans>History</Trans>,
              onClick: () =>
                void act(async () =>
                  setHistory({ note, rows: await api.homeMemoryHistory(agentId, note.id) }),
                ),
            },
          ]
        : []),
      {
        key: "forget",
        label: <Trans>Forget</Trans>,
        onClick: () => void act(() => api.forgetHomeMemory(agentId, note.id, note.revision)),
      },
      ...(!sharedOnly
        ? [
            {
              key: "delete",
              label: <Trans>Delete note</Trans>,
              onClick: () =>
                void act(() => api.forgetHomeMemory(agentId, note.id, note.revision, false)),
            },
          ]
        : []),
    ];

    return (
      <Card key={note.id}>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">
            {note.title || note.scope || (sharedOnly ? i18n._("About you") : i18n._("General"))}
            {!sharedOnly &&
              note.title &&
              note.scope &&
              note.title.toLowerCase() !== note.scope.toLowerCase() && (
                <Badge variant="outline">{note.scope}</Badge>
              )}
            {!sharedOnly && note.pinned && (
              <PinIcon aria-label={i18n._("Pinned")} className="size-4" />
            )}
            {!sharedOnly && note.origin === "automatic" && (
              <Badge variant="secondary">
                <Trans>Learned</Trans>
              </Badge>
            )}
            {(sharedOnly || note.aboutUser) && (
              <Badge variant="secondary">
                <Trans>Shared</Trans>
              </Badge>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <p className="whitespace-pre-wrap">{note.content}</p>
          {!sharedOnly && note.aliases.length > 0 && (
            <p className="text-xs text-muted-foreground">{note.aliases.join(", ")}</p>
          )}
          {!sharedOnly && note.expiresAt && (
            <p className="text-sm text-muted-foreground">
              {i18n._("Expires {date}", {
                date: new Date(note.expiresAt).toLocaleString(i18n.locale),
              })}
            </p>
          )}
          {!sharedOnly && note.sourceQuote && (
            <details>
              <summary className="cursor-pointer text-sm text-muted-foreground">
                <Trans>Source</Trans>
              </summary>
              <blockquote className="mt-2 border-l-2 pl-3 text-sm">{note.sourceQuote}</blockquote>
              {note.sourceEntryId && (
                <Link
                  className="text-sm underline"
                  to={`/agents/${agentId}/home?entry=${encodeURIComponent(note.sourceEntryId)}`}
                  onClick={() => setOpen(false)}
                >
                  <Trans>Open message</Trans>
                </Link>
              )}
            </details>
          )}
        </CardContent>
        <CardFooter className="flex flex-wrap gap-1">
          {actions.map((a) => (
            <Button key={a.key} size="sm" variant="ghost" disabled={busy} onClick={a.onClick}>
              {a.label}
            </Button>
          ))}
        </CardFooter>
      </Card>
    );
  };

  return (
    <>
      <ActionBtn icon={BrainIcon} label={<Trans>Memory</Trans>} onClick={() => setOpen(true)} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="top-0 right-0 left-auto flex h-[var(--app-height)] max-h-[var(--app-height)] w-full max-w-none translate-x-0 translate-y-0 flex-col rounded-none sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              <Trans>Home memory</Trans>
            </DialogTitle>
            <DialogDescription>
              <Trans>Private to you and this agent. New context keeps these notes.</Trans>
            </DialogDescription>
          </DialogHeader>
          {overview.error && <ResourceError error={overview.error} onRetry={overview.refresh} />}
          {overview.loading && <ResourceLoading label={i18n._("Loading memory")} />}
          {data && (
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
              <Segmented<HomeMemoryMode>
                className="w-full flex-wrap"
                value={data.mode}
                disabled={busy}
                label={i18n._("Memory mode")}
                onChange={(m) => void act(() => api.setHomeMemoryMode(agentId, m))}
                options={[
                  { value: "off", label: <Trans>Off</Trans> },
                  { value: "manual", label: <Trans>Remember when asked</Trans> },
                  { value: "automatic", label: <Trans>Learn from Home</Trans> },
                ]}
              />
              {data.mode === "automatic" && (
                <p className="text-sm text-muted-foreground">
                  <Trans>
                    Learn useful details from future Home messages using your Home model. Background
                    model usage may incur charges.
                  </Trans>
                </p>
              )}
              {data.error && (
                <Alert>
                  <AlertDescription>{data.error}</AlertDescription>
                </Alert>
              )}
              {data.mode === "automatic" && data.lastCapture && (
                <p className="text-xs text-muted-foreground">
                  <Trans>Last check</Trans> {formatRelativeTime(data.lastCapture.at)}
                  {" · "}
                  {data.lastCapture.saved > 0 ? (
                    <Trans>saved {data.lastCapture.saved}</Trans>
                  ) : data.lastCapture.candidates > 0 ? (
                    <Trans>nothing saved</Trans>
                  ) : (
                    <Trans>nothing new</Trans>
                  )}
                  {data.lastCapture.route === "tool" ? (
                    <>
                      {" · "}
                      <Trans>via tool call</Trans>
                    </>
                  ) : data.lastCapture.route === "text" ? (
                    <>
                      {" · "}
                      <Trans>via reply text</Trans>
                    </>
                  ) : null}
                </p>
              )}
              {data.lastTidy && (
                <p className="text-xs text-muted-foreground">
                  <Trans>Last tidy</Trans> {formatRelativeTime(data.lastTidy.at)}
                  {" · "}
                  {[
                    data.lastTidy.expired
                      ? i18n._("{count} expired", { count: data.lastTidy.expired })
                      : "",
                    data.lastTidy.duplicates
                      ? i18n._("{count} merged", { count: data.lastTidy.duplicates })
                      : "",
                    data.lastTidy.superseded
                      ? i18n._("{count} updated", { count: data.lastTidy.superseded })
                      : "",
                    data.lastTidy.organized
                      ? i18n._("{count} organized", { count: data.lastTidy.organized })
                      : "",
                    data.lastTidy.coalesced
                      ? i18n._("{count} coalesced", { count: data.lastTidy.coalesced })
                      : "",
                  ]
                    .filter(Boolean)
                    .join(", ") || i18n._("clean")}
                </p>
              )}
              {data.lastDream?.ideas?.length ? (
                <Alert>
                  <AlertDescription>
                    <ul className="list-disc pl-4 text-xs">
                      {data.lastDream.ideas.map((idea) => (
                        <li key={idea}>{idea}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              ) : null}
              {draft ? (
                <form
                  className="flex flex-col gap-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act(async () => {
                      const input = {
                        content: draft.content,
                        title: draft.title,
                        scope: draft.scope,
                        aliases: draft.aliases
                          .split(/[,，]/u)
                          .map((a) => a.trim())
                          .filter(Boolean),
                        kind: draft.kind,
                        placement: draft.placement,
                        aboutUser: draft.aboutUser,
                        expiresAt: draft.expiry ? new Date(draft.expiry).getTime() : null,
                      };
                      if (!draft.editing) await api.saveHomeMemory(agentId, input);
                      else
                        await api.editHomeMemory(agentId, draft.editing.id, {
                          ...input,
                          expectedRevision: draft.editing.revision,
                        });
                      setDraft(null);
                    });
                  }}
                >
                  <FieldGroup>
                    <FormField htmlFor="home-memory-title" label={<Trans>Title</Trans>}>
                      <Input
                        id="home-memory-title"
                        value={draft.title}
                        onChange={(e) => patch({ title: e.target.value })}
                        maxLength={200}
                      />
                    </FormField>
                    <FormField htmlFor="home-memory-content" label={<Trans>Memory</Trans>}>
                      <Textarea
                        id="home-memory-content"
                        value={draft.content}
                        onChange={(e) => patch({ content: e.target.value })}
                        maxLength={20000}
                        required
                      />
                    </FormField>
                    <FormField htmlFor="home-memory-scope" label={<Trans>Scope</Trans>}>
                      <Input
                        id="home-memory-scope"
                        value={draft.scope}
                        onChange={(e) => patch({ scope: e.target.value })}
                        maxLength={120}
                      />
                    </FormField>
                    <FormField htmlFor="home-memory-aliases" label={<Trans>Aliases</Trans>}>
                      <Input
                        id="home-memory-aliases"
                        value={draft.aliases}
                        onChange={(e) => patch({ aliases: e.target.value })}
                        placeholder={i18n._("dinner, restaurants, cuisine")}
                      />
                    </FormField>
                    <Field>
                      <FieldLabel>
                        <Trans>Kind</Trans>
                      </FieldLabel>
                      <Segmented<HomeMemory["kind"]>
                        value={draft.kind}
                        onChange={(kind) => patch({ kind })}
                        options={[
                          { value: "fact", label: <Trans>Fact</Trans> },
                          { value: "preference", label: <Trans>Preference</Trans> },
                          { value: "decision", label: <Trans>Decision</Trans> },
                        ]}
                      />
                    </Field>
                    {!draft.editing?.pinned && (
                      <Field>
                        <FieldLabel>
                          <Trans>Context</Trans>
                        </FieldLabel>
                        <Segmented<HomeMemory["placement"]>
                          value={draft.placement}
                          label={i18n._("Memory context")}
                          onChange={(placement) => patch({ placement })}
                          options={[
                            { value: "core", label: <Trans>Core</Trans> },
                            { value: "topic", label: <Trans>Topic</Trans> },
                          ]}
                        />
                        <p className="text-sm text-muted-foreground">
                          <Trans>Core loads on every Home turn. Topics load when relevant.</Trans>
                        </p>
                      </Field>
                    )}
                    <Field orientation="horizontal">
                      <FieldLabel htmlFor="home-memory-about-user">
                        <Trans>Share across my agents</Trans>
                      </FieldLabel>
                      <Switch
                        id="home-memory-about-user"
                        checked={draft.aboutUser}
                        onCheckedChange={(aboutUser) => patch({ aboutUser })}
                      />
                    </Field>
                    <FormField htmlFor="home-memory-expiry" label={<Trans>Expires</Trans>}>
                      <Input
                        id="home-memory-expiry"
                        type="datetime-local"
                        value={draft.expiry}
                        onChange={(e) => patch({ expiry: e.target.value })}
                      />
                    </FormField>
                  </FieldGroup>
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="ghost" onClick={() => setDraft(null)}>
                      <Trans>Cancel</Trans>
                    </Button>
                    <Button type="submit" disabled={busy || !draft.content.trim()}>
                      <Trans>Save memory</Trans>
                    </Button>
                  </div>
                </form>
              ) : (
                <>
                  <div className="flex flex-wrap gap-2">
                    <Input
                      className="min-w-36 flex-1"
                      aria-label={i18n._("Search memory")}
                      placeholder={i18n._("Search memory")}
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setOffset(0);
                      }}
                    />
                    <SearchModeSelect
                      value={searchMode}
                      triggerClassName="w-32"
                      onValueChange={(m) => {
                        setSearchMode(m);
                        setOffset(0);
                      }}
                    />
                    <ActionBtn
                      size="default"
                      variant="outline"
                      icon={PlusIcon}
                      label={<Trans>Add</Trans>}
                      onClick={() => {
                        setDraft(draftFromNote());
                        setHistory(undefined);
                      }}
                    />
                    {data.total > 0 && (
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() => void act(() => api.tidyHomeMemory(agentId, true))}
                      >
                        <Trans>Tidy</Trans>
                      </Button>
                    )}
                    {data.canUndoUpkeep && (
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() => void act(() => api.undoHomeMemoryUpkeep(agentId))}
                      >
                        <Trans>Undo tidy</Trans>
                      </Button>
                    )}
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {i18n._(
                      "Default context: {lines} / {maxLines} lines · {bytes} / {maxBytes} bytes",
                      {
                        lines: data.coreLines,
                        maxLines: data.coreMaxLines,
                        bytes: data.coreBytes.toLocaleString(i18n.locale),
                        maxBytes: data.coreMaxBytes.toLocaleString(i18n.locale),
                      },
                    )}
                  </p>
                  {search.error && <ResourceError error={search.error} onRetry={search.refresh} />}
                  {search.data?.warning && query.trim() && searchMode !== "fast" && (
                    <Alert>
                      <AlertDescription>{search.data.warning}</AlertDescription>
                    </Alert>
                  )}
                  <RetrievalIndexPanel
                    enabled={data.retrieval.enabled}
                    acceleration={data.retrieval.acceleration}
                    status={data.indexStatus}
                    embeddingModel={data.embeddingModel}
                    busy={busy}
                    onToggleEnabled={(enabled) =>
                      void act(() =>
                        api.setHomeMemoryRetrieval(agentId, { ...data.retrieval, enabled }),
                      )
                    }
                    onChangeAcceleration={(acceleration) =>
                      void act(() =>
                        api.setHomeMemoryRetrieval(agentId, { ...data.retrieval, acceleration }),
                      )
                    }
                    onRefresh={() => void act(() => api.refreshHomeMemory(agentId))}
                    onBuildEmbeddings={() =>
                      void act(() => api.refreshHomeMemory(agentId, true, true))
                    }
                    onPrepareDeepSearch={() =>
                      void act(() => api.refreshHomeMemory(agentId, true, true, true))
                    }
                  />
                  {search.loading && <ResourceLoading label={i18n._("Searching…")} />}
                  {!memories.length && !search.loading && (
                    <EmptyState title={<Trans>No memories</Trans>} />
                  )}
                  {[
                    {
                      label: i18n._("Default context"),
                      notes: memories.filter((n) => data.coreIds.includes(n.id)),
                    },
                    {
                      label: i18n._("Topics"),
                      notes: memories.filter((n) => !data.coreIds.includes(n.id)),
                    },
                  ]
                    .filter((g) => g.notes.length)
                    .map((g) => (
                      <section key={g.label} aria-label={g.label} className="flex flex-col gap-3">
                        <h3 className="font-medium">{g.label}</h3>
                        {g.notes.map((n) => renderCard(n))}
                      </section>
                    ))}
                  {data.sharedMemories?.length && !query.trim() ? (
                    <section
                      aria-label={i18n._("Shared across agents")}
                      className="flex flex-col gap-3"
                    >
                      <h3 className="font-medium">
                        <Trans>Shared across agents</Trans>
                      </h3>
                      {data.sharedMemories.map((n) => renderCard(n, true))}
                    </section>
                  ) : null}
                  <div className="flex justify-between gap-2">
                    <Button
                      variant="ghost"
                      disabled={offset === 0 || searchMode !== "fast"}
                      onClick={() => setOffset(Math.max(0, offset - 50))}
                    >
                      <Trans>Previous</Trans>
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={offset + 50 >= data.total || searchMode !== "fast"}
                      onClick={() => setOffset(offset + 50)}
                    >
                      <Trans>Next</Trans>
                    </Button>
                  </div>
                  {history && (
                    <section className="flex flex-col gap-3" aria-label={i18n._("Memory history")}>
                      <h3 className="font-medium">
                        <Trans>History</Trans>
                      </h3>
                      {history.rows.map((row) => (
                        <div className="flex items-start justify-between gap-3" key={row.revision}>
                          <p className="whitespace-pre-wrap text-sm">{row.content}</p>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy || row.revision === history.note.revision}
                            onClick={() =>
                              void act(async () => {
                                await api.restoreHomeMemory(
                                  agentId,
                                  history.note.id,
                                  row.revision,
                                  history.note.revision,
                                );
                                setHistory(undefined);
                              })
                            }
                          >
                            <Trans>Restore</Trans>
                          </Button>
                        </div>
                      ))}
                    </section>
                  )}
                  <Button
                    variant="ghost"
                    disabled={busy || !data.total}
                    onClick={async () => {
                      if (
                        await confirmAction({
                          title: i18n._("Forget all Home memory?"),
                          description: i18n._(
                            "Notes and their revision history will be deleted, and automatic learning will skip those facts. You can explicitly remember them again. Your Home conversation stays.",
                          ),
                          actionLabel: i18n._("Forget all"),
                        })
                      )
                        void act(() => api.clearHomeMemory(agentId));
                    }}
                  >
                    <Trans>Forget all memory</Trans>
                  </Button>
                </>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
