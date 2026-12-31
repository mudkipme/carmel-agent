import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { HomeMemory, HomeMemoryMode, HomeMemoryRevision } from "@carmel-agent/shared";
import { BrainIcon, PinIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { ActionBtn, Segmented } from "@/components/chat/ui-kit";
import { confirmRun } from "@/components/harness/settings/actions";
import { FieldList, FormActions } from "@/components/harness/settings/FieldList";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { formatRelativeTime } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import { EmptyState } from "./form-primitives";
import { ResourceError, ResourceLoading } from "./ResourceFeedback";
import { RetrievalIndexPanel, SearchModeSelect, type SearchMode } from "./RetrievalIndexPanel";

const draftFromNote = (note?: HomeMemory) => {
  const date = note?.expiresAt ? new Date(note.expiresAt) : null;
  return {
    editing: note,
    title: note?.title ?? "",
    content: note?.content ?? "",
    scope: note?.scope ?? "",
    aliases: note?.aliases.join(", ") ?? "",
    kind: (note?.kind ?? "fact") as HomeMemory["kind"],
    placement: (note?.placement ?? "topic") as HomeMemory["placement"],
    aboutUser: Boolean(note?.aboutUser),
    expiry: date
      ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
      : "",
  };
};
type MemoryDraft = ReturnType<typeof draftFromNote>;

export function HomeMemoryPanel({
  agentId,
  onMessagesDeleted,
}: {
  agentId: string;
  onMessagesDeleted: () => void;
}) {
  const [deletion, setDeletion] = useState<{
    id: string;
    preview: Awaited<ReturnType<typeof api.homeMemorySources>>;
  }>();
  const { i18n } = useLingui();
  const userId = useHarnessStore((s) => s.activeUserId);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [selectedMode, setSearchMode] = useState<SearchMode>("fast");
  const [draft, setDraft] = useState<MemoryDraft | null>(null);
  const [history, setHistory] = useState<{ note: HomeMemory; rows: HomeMemoryRevision[] }>();
  const { busy, run } = useAsyncAction();
  const [mountedAt] = useState(() => Date.now());
  const notifiedAt = useRef(mountedAt);

  const { data: noticeData, refresh: refreshNotices } = useRemoteResource({
    key: `home-memory-notices:${userId}:${agentId}`,
    topics: ["homes"],
    load: (signal) => api.homeMemoryNotice(agentId, signal),
  });
  const overview = useRemoteResource({
    key: `home-memory:${userId}:${agentId}:${query}:${offset}`,
    enabled: open,
    topics: ["homes"],
    load: (signal) => api.homeMemory(agentId, query, offset, signal),
  });
  const searchMode =
    overview.data?.embeddingModel && overview.data.mode !== "off" ? selectedMode : "fast";
  const searching = Boolean(query.trim()) && searchMode !== "fast";
  const search = useRemoteResource({
    key: `home-memory-search:${userId}:${agentId}:${query}:${searchMode}`,
    enabled: open && searching,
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
    if (!noticeData?.lastCaptureAt || noticeData.lastCaptureAt <= notifiedAt.current) return;
    const notes = noticeData.changes;
    notifiedAt.current = noticeData.lastCaptureAt;
    if (!notes.length) return;
    const undo = async (note: Pick<HomeMemory, "id" | "revision">) => {
      if (note.revision === 1) return api.forgetHomeMemory(agentId, note.id, note.revision);
      const prev = (await api.homeMemoryHistory(agentId, note.id)).find(
        (i) => i.revision === note.revision - 1,
      );
      if (prev) await api.restoreHomeMemory(agentId, note.id, prev.revision, note.revision);
    };
    toast(
      i18n._("Remembered {count, plural, one {# detail} other {# details}}", {
        count: notes.length,
      }),
      {
        id: `home-memory:${userId}:${agentId}:${noticeData.lastCaptureAt}`,
        action: { label: i18n._("Review"), onClick: () => setOpen(true) },
        cancel: {
          label: i18n._("Undo"),
          onClick: () =>
            void Promise.all(notes.map(undo))
              .then(() => refreshNotices())
              .catch((e) => showError(i18n._("Memory action failed"), e)),
        },
      },
    );
  }, [noticeData, agentId, userId, i18n, refreshNotices]);

  const data = overview.data;
  const trimmedQuery = query.trim();
  const memories = searching ? search.data?.memories : data?.memories;
  const sharedMemories = trimmedQuery ? [] : (data?.sharedMemories ?? []);
  const patch = (p: Partial<MemoryDraft>) => setDraft((prev) => (prev ? { ...prev, ...p } : prev));
  const openDraft = (note?: HomeMemory) => {
    setDraft(draftFromNote(note));
    setHistory(undefined);
  };

  useEffect(() => {
    if (memories && history && !memories.some((n) => n.id === history.note.id))
      setHistory(undefined);
  }, [memories, history]);

  const saveDraft = (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    void act(async () => {
      const { editing, expiry, aliases, ...fields } = draft;
      const input = {
        ...fields,
        aliases: aliases
          .split(/[,，]/u)
          .map((a) => a.trim())
          .filter(Boolean),
        expiresAt: expiry ? new Date(expiry).getTime() : null,
      };
      if (!editing) await api.saveHomeMemory(agentId, input);
      else
        await api.editHomeMemory(agentId, editing.id, {
          ...input,
          expectedRevision: editing.revision,
        });
      setDraft(null);
    });
  };

  const renderCard = (note: HomeMemory, sharedOnly = false) => {
    const edit = (body: Omit<Parameters<typeof api.editHomeMemory>[2], "expectedRevision">) => () =>
      void act(() =>
        api.editHomeMemory(agentId, note.id, { expectedRevision: note.revision, ...body }),
      );
    const forget = (suppress?: boolean) => () =>
      void act(() => api.forgetHomeMemory(agentId, note.id, note.revision, suppress));
    const loadHistory = () =>
      void act(async () =>
        setHistory({ note, rows: await api.homeMemoryHistory(agentId, note.id) }),
      );
    const btn = (label: ReactNode, onClick: () => void) => (
      <Button size="sm" variant="ghost" disabled={busy} onClick={onClick}>
        {label}
      </Button>
    );
    const showScope =
      !sharedOnly &&
      note.title &&
      note.scope &&
      note.title.toLowerCase() !== note.scope.toLowerCase();
    return (
      <Card key={note.id}>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">
            {note.title || note.scope || (sharedOnly ? i18n._("About you") : i18n._("General"))}
            {showScope && <Badge variant="outline">{note.scope}</Badge>}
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
          {!sharedOnly && (
            <>
              {btn(
                note.pinned ? <Trans>Unpin</Trans> : <Trans>Pin</Trans>,
                edit({ pinned: !note.pinned }),
              )}
              {btn(<Trans>Edit</Trans>, () => openDraft(note))}
              {!note.pinned &&
                btn(
                  note.placement === "core" ? (
                    <Trans>Move to topics</Trans>
                  ) : (
                    <Trans>Use as core</Trans>
                  ),
                  edit({ placement: note.placement === "core" ? "topic" : "core" }),
                )}
              {btn(<Trans>History</Trans>, loadHistory)}
            </>
          )}
          {btn(<Trans>Forget</Trans>, forget())}
          {!sharedOnly && btn(<Trans>Delete note</Trans>, forget(false))}
          {!sharedOnly &&
            note.hasSources &&
            btn(
              <Trans>Delete source messages</Trans>,
              () =>
                void run(async () => {
                  try {
                    const preview = await api.homeMemorySources(agentId, note.id);
                    setDeletion({ id: note.id, preview });
                  } catch (error) {
                    showError(i18n._("Memory action failed"), error);
                  }
                }),
            )}
        </CardFooter>
      </Card>
    );
  };

  const tidy = data?.lastTidy;
  const tidySummary =
    tidy &&
    [
      tidy.expired && i18n._("{count} expired", { count: tidy.expired }),
      tidy.duplicates && i18n._("{count} merged", { count: tidy.duplicates }),
      tidy.superseded && i18n._("{count} updated", { count: tidy.superseded }),
      tidy.organized && i18n._("{count} organized", { count: tidy.organized }),
      tidy.coalesced && i18n._("{count} coalesced", { count: tidy.coalesced }),
    ]
      .filter(Boolean)
      .join(", ");
  const capture = data?.mode === "automatic" ? data.lastCapture : undefined;
  const captureRoute =
    capture?.route === "tool" ? (
      <Trans>via tool call</Trans>
    ) : capture?.route === "text" ? (
      <Trans>via reply text</Trans>
    ) : null;
  const alertBox = (body: ReactNode) => (
    <Alert>
      <AlertDescription>{body}</AlertDescription>
    </Alert>
  );
  const resetFilter =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v);
      setOffset(0);
    };

  const coreIds = new Set(data?.coreIds);
  const searchLabel = i18n._("Search memory");

  const draftForm = draft && (
    <form className="flex flex-col gap-4" onSubmit={saveDraft}>
      <FieldList
        state={[draft, patch]}
        fields={[
          { id: "home-memory-title", name: "title", label: <Trans>Title</Trans>, maxLength: 200 },
          {
            id: "home-memory-content",
            name: "content",
            as: "textarea",
            label: <Trans>Memory</Trans>,
            maxLength: 20000,
            required: true,
          },
          { id: "home-memory-scope", name: "scope", label: <Trans>Scope</Trans>, maxLength: 120 },
          {
            id: "home-memory-aliases",
            name: "aliases",
            label: <Trans>Aliases</Trans>,
            placeholder: i18n._("dinner, restaurants, cuisine"),
          },
          <Field key="kind">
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
          </Field>,
          !draft.editing?.pinned && (
            <Field key="placement">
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
          ),
          {
            id: "home-memory-about-user",
            name: "aboutUser",
            as: "switch",
            label: <Trans>Share across my agents</Trans>,
          },
          {
            id: "home-memory-expiry",
            name: "expiry",
            type: "datetime-local",
            label: <Trans>Expires</Trans>,
          },
        ]}
      />
      <FormActions
        size="default"
        submitType="submit"
        busy={busy}
        disabled={!draft.content.trim()}
        onCancel={() => setDraft(null)}
        submitLabel={<Trans>Save memory</Trans>}
      />
    </form>
  );

  const topics = new Map<string, HomeMemory[]>();
  for (const note of memories ?? []) {
    if (coreIds.has(note.id)) continue;
    const key = (note.scope || note.title || note.id).normalize("NFKC").toLowerCase();
    const group = topics.get(key);
    if (group) group.push(note);
    else topics.set(key, [note]);
  }
  const listView = data && (
    <>
      <div className="flex flex-wrap gap-2">
        <Input
          className="min-w-36 flex-1"
          aria-label={searchLabel}
          placeholder={searchLabel}
          value={query}
          onChange={(e) => resetFilter(setQuery)(e.target.value)}
        />
        {data.embeddingModel && data.mode !== "off" && (
          <SearchModeSelect
            value={searchMode}
            triggerClassName="w-32"
            onValueChange={resetFilter(setSearchMode)}
          />
        )}
        <ActionBtn
          size="default"
          variant="outline"
          icon={PlusIcon}
          label={<Trans>Add</Trans>}
          onClick={() => openDraft()}
        />
        {data.total > 0 && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              void act(() =>
                api.tidyHomeMemory(agentId, data.mode === "automatic" && data.crossSessionLearning),
              )
            }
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
        {i18n._("Default context: {lines} / {maxLines} lines · {bytes} / {maxBytes} bytes", {
          lines: data.coreLines,
          maxLines: data.coreMaxLines,
          bytes: data.coreBytes.toLocaleString(i18n.locale),
          maxBytes: data.coreMaxBytes.toLocaleString(i18n.locale),
        })}
      </p>
      {search.error && <ResourceError error={search.error} onRetry={search.refresh} />}
      {search.data?.warning &&
        trimmedQuery &&
        searchMode !== "fast" &&
        alertBox(search.data.warning)}
      {data.embeddingModel && (
        <RetrievalIndexPanel
          enabled={data.retrieval.enabled}
          status={data.indexStatus}
          embeddingModel={data.embeddingModel}
          busy={busy}
          onToggleEnabled={(enabled) =>
            void act(() => api.setHomeMemoryRetrieval(agentId, { enabled }))
          }
          onRefresh={() => void act(() => api.refreshHomeMemory(agentId))}
        />
      )}
      {search.loading && <ResourceLoading label={i18n._("Searching…")} />}
      {!memories?.length && !sharedMemories.length && !search.loading && (
        <EmptyState title={<Trans>No memories</Trans>} />
      )}
      {(
        [
          [i18n._("Default context"), (memories ?? []).filter((n) => coreIds.has(n.id)), false],
          [i18n._("Topics"), [...topics.values()].flat(), false],
          [i18n._("Shared across agents"), sharedMemories, true],
        ] as const
      )
        .filter(([, notes]) => notes.length > 0)
        .map(([label, notes, shared]) => (
          <section key={label} aria-label={label} className="flex flex-col gap-3">
            <h3 className="font-medium">{label}</h3>
            {notes.map((n) => renderCard(n, shared))}
          </section>
        ))}
      <div className="flex justify-between gap-2">
        <Button
          variant="ghost"
          disabled={offset === 0 || searching}
          onClick={() => setOffset(Math.max(0, offset - 50))}
        >
          <Trans>Previous</Trans>
        </Button>
        <Button
          variant="ghost"
          disabled={offset + 50 >= data.total || searching}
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
        onClick={() =>
          void confirmRun(
            [
              i18n._("Forget all Home memory?"),
              i18n._(
                "Notes and their revision history will be deleted, and automatic learning will skip those facts. You can explicitly remember them again. Your Home conversation stays.",
              ),
              i18n._("Forget all"),
            ],
            () => act(() => api.clearHomeMemory(agentId)),
          )
        }
      >
        <Trans>Forget all memory</Trans>
      </Button>
    </>
  );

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
              {data.mode === "automatic" && (
                <Field orientation="horizontal">
                  <FieldLabel htmlFor="home-memory-cross-session">
                    <Trans>Also learn from future messages in other sessions</Trans>
                  </FieldLabel>
                  <Switch
                    id="home-memory-cross-session"
                    checked={data.crossSessionLearning}
                    disabled={busy}
                    onCheckedChange={(enabled) =>
                      void act(() => api.setCrossSessionLearning(agentId, enabled))
                    }
                  />
                </Field>
              )}
              {data.error && alertBox(data.error)}
              {capture && (
                <p className="text-xs text-muted-foreground">
                  <Trans>Last check</Trans> {formatRelativeTime(capture.at)}
                  {" · "}
                  {capture.saved > 0 ? (
                    <Trans>saved {capture.saved}</Trans>
                  ) : capture.candidates > 0 ? (
                    <Trans>nothing saved</Trans>
                  ) : (
                    <Trans>nothing new</Trans>
                  )}
                  {captureRoute && <> · {captureRoute}</>}
                </p>
              )}
              {tidy && (
                <p className="text-xs text-muted-foreground">
                  <Trans>Last tidy</Trans> {formatRelativeTime(tidy.at)}
                  {" · "}
                  {tidySummary || i18n._("clean")}
                </p>
              )}
              {data.mode === "automatic" &&
                data.crossSessionLearning &&
                Boolean(data.lastDream?.ideas?.length) &&
                alertBox(
                  <ul className="list-disc pl-4 text-xs">
                    {data.lastDream!.ideas.map((idea) => (
                      <li key={idea}>{idea}</li>
                    ))}
                  </ul>,
                )}
              {draftForm ?? listView}
            </div>
          )}
        </DialogContent>
      </Dialog>
      {deletion && (
        <AlertDialog
          open
          onOpenChange={(value) => {
            if (!value) setDeletion(undefined);
          }}
        >
          <AlertDialogContent className="max-h-[90dvh] w-[calc(100%-2rem)] grid-rows-[auto_minmax(0,1fr)_auto]">
            <AlertDialogHeader>
              <AlertDialogTitle>
                <Trans>Delete source messages?</Trans>
              </AlertDialogTitle>
              <AlertDialogDescription>
                <Trans>
                  This will forget the note and permanently delete the exchanges below, including
                  replies, images and tool results. Other saved notes stay. This cannot be undone.
                </Trans>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="min-h-0 space-y-4 overflow-y-auto text-sm wrap-anywhere">
              {deletion.preview.conversations.map((conversation, i) => (
                <section key={i} className="space-y-2">
                  <h3 className="font-semibold">{conversation.title}</h3>
                  {conversation.messages.map((message, j) => (
                    <div key={j} className="border-l-2 pl-3">
                      <p className="text-xs text-muted-foreground">
                        {message.role === "user" ? (
                          <Trans>User</Trans>
                        ) : message.role === "assistant" ? (
                          <Trans>Agent</Trans>
                        ) : (
                          <Trans>Tool result</Trans>
                        )}
                      </p>
                      <p className="whitespace-pre-wrap">{message.text}</p>
                      {message.images > 0 && (
                        <p>
                          <Trans>Images</Trans> · {message.images}
                        </p>
                      )}
                    </div>
                  ))}
                </section>
              ))}
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>
                <Trans>Cancel</Trans>
              </AlertDialogCancel>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await api.deleteHomeMemorySources(agentId, deletion.id, {
                      version: deletion.preview.version,
                    });
                    setDeletion(undefined);
                    onMessagesDeleted();
                  })
                }
              >
                <Trans>Delete permanently</Trans>
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}
