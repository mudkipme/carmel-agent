import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  CornerDownRightIcon,
  EraserIcon,
  Loader2Icon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  getUserRequestReceipt,
  type AgentConfig,
  type MessageReference,
  type ModelRef,
  type ProviderConfig,
  type QueuedInputItem,
  type Session,
} from "@carmel-agent/shared";
import { AgentCommandPalette } from "@/components/harness/AgentCommandPalette";
import { HomeMemoryPanel } from "@/components/harness/HomeMemoryPanel";
import { TaskSubtasks } from "@/components/tasks/TaskSubtasks";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  fullscreenDialogContentClass,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { AgentRequestArea } from "@/components/chat/AgentRequestCard";
import { AutoScrollTranscript } from "@/components/chat/AutoScrollTranscript";
import { ChatInput, type ChatInputHandle } from "@/components/chat/ChatInput";
import { ChatMessages } from "@/components/chat/ChatMessages";
import { ChatWelcome } from "@/components/chat/ChatWelcome";
import { ContextPressureNotice } from "@/components/chat/ContextPressureNotice";
import { ModelCommandDialog } from "@/components/chat/ModelCommandDialog";
import { ActionBtn, IconBtn } from "@/components/chat/ui-kit";
import { UserRequestCards } from "@/components/chat/UserRequestCards";
import { WorkspaceFileLinkAgentContext } from "@/components/chat/workspace-file-links";
import { useMessageMutations } from "@/hooks/use-message-mutations";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useModelSelection, useSessionAgent } from "@/hooks/use-session-agent";
import { useMediaQuery } from "@/hooks/use-ui-helpers";
import { confirmAction } from "@/lib/action-dialogs";
import { api } from "@/lib/api";
import { errorMessage, showError } from "@/lib/errors";
import { takePendingPrompt } from "@/lib/pending-prompts";
import { draftStorageKey, writeSessionDraft } from "@/lib/session-draft";
import { cn } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";

type PiChatProps = {
  agentConfig: AgentConfig;
  session: Session;
  modelRef: ModelRef;
  modelRefs: ModelRef[];
  providerConfigs: ProviderConfig[];
  collapseRunDetails?: boolean;
  onStreamingChange?: (streaming: boolean, hasStreamed: boolean) => void;
  browserRequest?: ReactNode;
  headerActionsTarget?: HTMLElement | null;
};

const runOp = (op: () => Promise<unknown>, err: string, after?: () => void) =>
  void op()
    .then(() => after?.())
    .catch((e) => showError(err, e));

export function PiChat(props: PiChatProps) {
  const { agentConfig, session, modelRef, onStreamingChange } = props;
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const wideHeader = useMediaQuery("(min-width: 48rem)");
  const [searchParams] = useSearchParams();
  const entryAnchor = searchParams.get("entry");
  const transcriptRef = useRef<HTMLDivElement>(null);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const activeUserId = useHarnessStore((s) => s.activeUserId);
  const moveHomeToSession = useHarnessStore((s) => s.moveHomeToSession);
  const hasStreamedRef = useRef(false);
  const draftRef = useRef<{ text: string; refs: MessageReference[] }>({ text: "", refs: [] });
  const suggestMessage = useCallback((text: string) => chatInputRef.current?.suggestText(text), []);
  const [atBottom, setAtBottom] = useState(true);
  const [modelDialogOpen, setModelDialogOpen] = useState(false);
  const [dismissedHomeErrors, setDismissedHomeErrors] = useState<string[]>([]);

  const sa = useSessionAgent(agentConfig, session, modelRef);
  const { agent, sendMessage, snapshot: s } = sa;
  const mutations = useMessageMutations(sa.agentRef, sa.sessionRef);
  const modelSelection = useModelSelection({ ...sa, modelRef, session });

  const homeStatus = useRemoteResource({
    key: `home-status:${session.id}`,
    enabled: Boolean(session.home),
    load: (signal) => api.homeStatus(agentConfig.id, signal),
    topics: ["homes"],
  });
  const homeError = homeStatus.data?.events.find(
    (e) => e.error && !dismissedHomeErrors.includes(e.id),
  );
  useEffect(() => {
    if (session.home && homeStatus.data) agent?.applyHomeEvents(homeStatus.data.events);
  }, [agent, homeStatus.data, session.home]);

  useEffect(() => {
    const home = homeStatus.data?.home;
    const observedAt = sa.sessionRef.current.observedAt;
    if (!session.home || !home || !observedAt || !atBottom || s.historyOnly) return;
    if (
      !document.hidden &&
      document.hasFocus() &&
      home.lastReadAt < home.activityAt &&
      observedAt >= home.activityAt
    )
      void api.readHome(agentConfig.id, observedAt).catch(() => undefined);
  }, [
    agentConfig.id,
    atBottom,
    homeStatus.data,
    session.home,
    sa.sessionRef,
    s.historyOnly,
    s.messages,
  ]);

  useEffect(() => {
    if (agent && entryAnchor)
      runOp(() => agent.openEntry(entryAnchor), i18n._("Unable to open the earlier message"));
  }, [agent, entryAnchor, i18n]);

  useEffect(() => {
    if (!agent || session.issueId) return;
    const pending = takePendingPrompt(session.id);
    if (!pending) return;
    void sendMessage(pending.text, pending.images, pending.references).then((res) => {
      if (res.status !== "rejected" || draftRef.current.text.length || draftRef.current.refs.length)
        return;
      draftRef.current = { text: pending.text, refs: pending.references ?? [] };
      chatInputRef.current?.insertText(pending.text, pending.references);
    });
  }, [agent, sendMessage, session.id, session.issueId]);

  useEffect(() => {
    if (s.isStreaming) hasStreamedRef.current = true;
    onStreamingChange?.(s.isStreaming, hasStreamedRef.current);
  }, [onStreamingChange, s.isStreaming]);

  const waiting = s.userRequests.filter((r) => r.status === "pending" || r.delivery === "pending");
  const receiptIds = new Set(s.messages.map((m) => getUserRequestReceipt(m)?.requestId));
  const respondedSecrets = new Map(
    s.userRequests
      .filter((r) => r.kind === "secret" && r.status !== "pending")
      .map((r) => [r.id, r]),
  );
  const requestCards = (requests: typeof s.userRequests) =>
    requests.length && !session.issueId ? (
      <UserRequestCards
        requests={requests}
        disabled={s.isStreaming}
        canManageAgentSecrets={activeUserId === agentConfig.ownerUserId}
        sharedAgent={Boolean(agentConfig.shared)}
        onChanged={() => agent!.refreshConnection()}
        onContinue={() => agent!.resume()}
      />
    ) : null;
  const pendingSecretCards = requestCards(
    waiting.filter((r) => respondedSecrets.has(r.id) && !receiptIds.has(r.id)),
  );
  const composerCards = requestCards(waiting.filter((r) => !respondedSecrets.has(r.id)));

  const homeBusy =
    s.isStreaming ||
    s.hasPendingWork ||
    s.queuedInputs.length > 0 ||
    Boolean(homeStatus.data?.events.some((e) => e.status === "queued" || e.status === "running"));
  const emptyHome = Boolean(
    session.home &&
    !homeBusy &&
    !waiting.length &&
    !searchParams.has("subtask") &&
    !(s.messages.length || s.olderCursor || s.historyOnly || s.streamingMessage),
  );
  const homeOp = (op: () => Promise<unknown>, err: string) =>
    runOp(op, err, () => void agent?.refreshConnection());
  const clearHome = () =>
    void confirmAction({
      title: i18n._("Clear Home history?"),
      description: i18n._(
        "This removes the conversation history from Home. Saved memory, tasks, and schedules are kept.",
      ),
      actionLabel: i18n._("Clear history"),
    }).then(
      (ok) => ok && homeOp(() => api.clearHome(agentConfig.id), i18n._("Unable to clear history")),
    );
  const cmd = (
    name: string,
    label: string,
    icon: typeof SquareIcon,
    disabled: boolean,
    showInHeader: boolean,
    onSelect: () => void,
  ) => ({ name, label, icon, disabled, showInHeader, onSelect });
  const homeCommands = session.home
    ? [
        cmd(
          "stop",
          i18n._("Stop Home"),
          SquareIcon,
          !homeBusy,
          homeBusy,
          () => void agent?.abort(),
        ),
        cmd("new", i18n._("New context"), PlusIcon, homeBusy, !emptyHome, () =>
          homeOp(() => api.resetHome(agentConfig.id), i18n._("Unable to start a new context")),
        ),
        cmd(
          "session",
          i18n._("Move to session"),
          ArrowUpRightIcon,
          homeBusy || emptyHome,
          false,
          () =>
            void moveHomeToSession(agentConfig.id)
              .then((created) => {
                toast.success(i18n._("Moved to new session"));
                navigate(`/agents/${created.agentId}/sessions/${created.id}`);
              })
              .catch((e) => showError(i18n._("Unable to move to a new session"), e)),
        ),
        cmd("clear", i18n._("Clear history"), EraserIcon, homeBusy, !emptyHome, clearHome),
      ]
    : [];

  const homeActions = session.home && (
    <>
      <HomeMemoryPanel
        key={`${activeUserId}:${agentConfig.id}`}
        agentId={agentConfig.id}
        onMessagesDeleted={() => void agent?.refreshConnection()}
      />
      {homeStatus.data?.home?.paused && (
        <ActionBtn
          icon={PlayIcon}
          label={<Trans>Resume updates</Trans>}
          onClick={() =>
            void api
              .resumeHome(agentConfig.id)
              .then(homeStatus.refresh)
              .catch((e) => toast.error(errorMessage(e)))
          }
        />
      )}
      {homeCommands
        .filter((c) => c.showInHeader)
        .map(({ name, icon, label, disabled, onSelect }) => (
          <ActionBtn key={name} icon={icon} label={label} disabled={disabled} onClick={onSelect} />
        ))}
    </>
  );

  const readOnly = Boolean(session.issueId || s.historyOnly);
  const renderKey = `${s.messages.length}:${s.streamingMessage?.timestamp ?? ""}:${s.isStreaming ? "streaming" : "idle"}`;
  const connMsg =
    s.connection.status === "reconnecting"
      ? `${i18n._("Connection lost.")} ${s.connection.message}`
      : undefined;
  const catchLoad = (fn: () => Promise<void>, err: string) => () =>
    fn().catch((e) => showError(err, e));
  const dismissHomeErr = (id: string) => {
    setDismissedHomeErrors((c) => [...c, id]);
    runOp(
      () => api.dismissHomeError(agentConfig.id, id),
      i18n._("Unable to dismiss the error"),
      homeStatus.refresh,
    );
  };

  return (
    <WorkspaceFileLinkAgentContext value={agentConfig.id}>
      <div className="relative flex h-full min-h-0 flex-col">
        {(!session.home || searchParams.has("subtask")) && (
          <div className="max-h-1/2 shrink-0 overflow-y-auto px-4">
            <TaskSubtasks sessionId={searchParams.get("subtaskSession") ?? session.id} />
          </div>
        )}
        {session.home &&
          homeStatus.data?.deliveries.some((d) => ["uncertain", "failed"].includes(d.status)) && (
            <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
              <Trans>
                An IM delivery needs attention. Check Integrations for its status before resending.
              </Trans>
            </p>
          )}
        {session.home && homeError && (
          <ChatErrorNotice
            message={homeError.error!}
            onDismiss={() => dismissHomeErr(homeError.id)}
          />
        )}
        {homeActions &&
          (wideHeader && props.headerActionsTarget ? (
            createPortal(homeActions, props.headerActionsTarget)
          ) : (
            <div className="flex flex-wrap justify-end gap-1 border-b px-3 py-1">{homeActions}</div>
          ))}
        {session.issueId && (
          <div className="flex items-center justify-between gap-3 border-b px-4 py-2 text-sm text-muted-foreground">
            <span>
              <Trans>Issue conversation · Read-only history</Trans>
            </span>
            <Button asChild variant="outline" size="sm">
              <Link to={`/agents/${session.agentId}/tasks/${session.issueId}`}>
                <Trans>Back to issue</Trans>
              </Link>
            </Button>
          </div>
        )}
        {(connMsg || s.errorMessage) && (
          <ChatErrorNotice
            message={connMsg ?? s.errorMessage!}
            reconnecting={Boolean(connMsg)}
            onDismiss={connMsg ? undefined : () => agent?.dismissError()}
          />
        )}
        {s.contextPressure && <ContextPressureNotice pressure={s.contextPressure} />}
        {!session.issueId && s.hasPendingWork && !s.isStreaming && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 border-b bg-muted px-4 py-2 text-sm"
          >
            <span className="min-w-0 flex-1">
              <Trans>
                This conversation has unfinished work. Resume or stop it before retrying or editing
                messages.
              </Trans>
            </span>
            <ActionBtn
              variant="outline"
              label={<Trans>Resume</Trans>}
              onClick={() => void agent?.resume()}
            />
            <ActionBtn
              variant="outline"
              label={<Trans>Stop</Trans>}
              onClick={() => void agent?.abort()}
            />
          </div>
        )}
        <div className="min-h-0 flex-1">
          {agent ? (
            <div
              className={cn(
                "agent-chat-host flex h-full min-h-0 flex-col bg-background text-foreground",
                emptyHome && "overflow-y-auto",
              )}
            >
              <AutoScrollTranscript
                scrollResetKey={session.id}
                renderKey={renderKey}
                highlightedEntryId={entryAnchor ?? undefined}
                highlightSyncKey={s.messages}
                isStreaming={s.isStreaming}
                empty={emptyHome}
                onAtBottomChange={setAtBottom}
                onLoadEarlier={
                  s.olderCursor
                    ? catchLoad(() => agent.loadOlder(), i18n._("Unable to load history"))
                    : undefined
                }
                onLoadLatest={
                  s.olderCursor || s.loadedEarlier || s.historyOnly
                    ? catchLoad(
                        () => agent.refreshConnection(),
                        i18n._("Unable to load the latest messages"),
                      )
                    : undefined
                }
              >
                {(activeHighlightId) => (
                  <>
                    {emptyHome && <ChatWelcome agent={agentConfig} mode="home" />}
                    <ChatMessages
                      transcriptRef={transcriptRef}
                      agentId={agentConfig.id}
                      sessionId={session.id}
                      messages={s.messages}
                      messageEntryIds={s.messageEntryIds}
                      highlightedEntryId={activeHighlightId}
                      streamingMessage={s.streamingMessage}
                      pendingToolCalls={s.pendingToolCalls}
                      nestedTools={s.nestedTools}
                      isStreaming={s.isStreaming}
                      collapseRunDetails={props.collapseRunDetails}
                      renderCompletedSecret={(id) => {
                        const r = respondedSecrets.get(id);
                        return r ? requestCards([r]) : null;
                      }}
                      onEditMessage={readOnly ? undefined : mutations.editMessage}
                      onRetryMessage={readOnly ? undefined : mutations.retryFromMessage}
                      onForkMessage={readOnly ? undefined : mutations.forkFromMessage}
                      onSuggestMessage={readOnly ? undefined : suggestMessage}
                    />
                    {pendingSecretCards && <div className="py-3">{pendingSecretCards}</div>}
                  </>
                )}
              </AutoScrollTranscript>
              {!session.home && !session.taskId && !session.issueId && !session.collaborationId && (
                <SelectionTaskAction
                  key={session.id}
                  transcript={transcriptRef}
                  session={session}
                />
              )}
              <AgentRequestArea>
                {(composerCards || props.browserRequest) && (
                  <>
                    {composerCards}
                    {props.browserRequest}
                  </>
                )}
              </AgentRequestArea>
              {!readOnly && (
                <div
                  hidden={waiting.length > 0}
                  className={cn(
                    "shrink-0 px-3 pt-2 pb-[calc(0.75rem+var(--safe-bottom))] sm:px-4",
                    emptyHome && "mb-auto pb-6",
                  )}
                >
                  <div
                    className={cn(
                      "mx-auto w-full max-w-[var(--line-width)] min-w-0",
                      emptyHome && "px-1 sm:px-5",
                    )}
                  >
                    <ComposeQueue
                      items={s.queuedInputs}
                      canSteer={s.isStreaming}
                      sessionId={session.id}
                      onDone={session.home ? homeStatus.refresh : undefined}
                    />
                    <ChatInput
                      draftKey={draftStorageKey(activeUserId, "session", session.id)}
                      agentId={agentConfig.id}
                      sessionId={session.id}
                      canReadFiles={agentConfig.permissions.read}
                      canWriteFiles={agentConfig.permissions.write}
                      initialReferences={draftRef.current.refs}
                      onReferencesChange={(refs) => (draftRef.current.refs = refs)}
                      ref={chatInputRef}
                      autoFocus={emptyHome}
                      textareaClassName={emptyHome ? "min-h-20" : undefined}
                      leadingActions={
                        <AgentCommandPalette
                          agent={agentConfig}
                          onInsert={(t) => {
                            draftRef.current.text = t;
                            chatInputRef.current?.insertText(t);
                          }}
                          systemCommands={homeCommands}
                        />
                      }
                      currentModel={s.model}
                      thinkingLevel={s.thinkingLevel}
                      isStreaming={s.isStreaming}
                      allowQueueWhileStreaming={!session.issueId}
                      initialValue={draftRef.current.text}
                      onDraftChange={(text) => (draftRef.current.text = text)}
                      onThinkingLevelChange={modelSelection.setThinkingLevel}
                      onSend={sendMessage}
                      onAbort={() => void agent.abort()}
                      onModelSelect={() => setModelDialogOpen(true)}
                    />
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
              <Trans>Loading chat...</Trans>
            </div>
          )}
        </div>
      </div>
      <ModelCommandDialog
        open={modelDialogOpen}
        onOpenChange={setModelDialogOpen}
        modelRefs={props.modelRefs}
        providerConfigs={props.providerConfigs}
        selectedModelRefId={session.modelRefId}
        onSelect={(next) => {
          setModelDialogOpen(false);
          void modelSelection.selectModel(next);
        }}
      />
      <MessageEditDialog mutations={mutations} />
    </WorkspaceFileLinkAgentContext>
  );
}

function ChatErrorNotice(p: { message: string; onDismiss?: () => void; reconnecting?: boolean }) {
  const { i18n } = useLingui();
  const Icon = p.reconnecting ? Loader2Icon : AlertCircleIcon;
  return (
    <div
      role="alert"
      aria-live="assertive"
      className={cn(
        "flex items-start gap-2 border-b px-4 py-2 text-sm",
        p.reconnecting ? "bg-muted text-muted-foreground" : "bg-destructive/10 text-destructive",
      )}
    >
      <Icon className={cn("mt-0.5 size-4 shrink-0", p.reconnecting && "animate-spin")} />
      <span className="min-w-0 flex-1 break-words">{p.message}</span>
      {!p.reconnecting && p.onDismiss && (
        <IconBtn
          icon={XIcon}
          size="icon-xs"
          label={i18n._("Dismiss error")}
          className="-mr-1 shrink-0"
          onClick={p.onDismiss}
        />
      )}
    </div>
  );
}

function ComposeQueue(p: {
  items: readonly QueuedInputItem[];
  canSteer: boolean;
  sessionId: string;
  onDone?: () => void;
}) {
  const { i18n } = useLingui();
  if (!p.items.length) return null;
  const sid = p.sessionId;
  const q = (op: () => Promise<unknown>, err: string) => () => runOp(op, err, p.onDone);
  const promote = (id: string) =>
    q(() => api.promoteQueuedSessionInput(sid, id), i18n._("Unable to steer with queued message"));
  const move = (id: string, dir: "up" | "down") =>
    q(() => api.moveQueuedSessionInput(sid, id, dir), i18n._("Unable to reorder queued message"));
  const cancel = (id: string) =>
    q(() => api.cancelQueuedSessionInput(sid, id), i18n._("Unable to cancel queued message"));
  type QueueBtn = [typeof ZapIcon, string, boolean, () => void];
  const renderBtn = ([icon, label, off, fn]: QueueBtn) => (
    <IconBtn key={label} icon={icon} size="icon-xs" disabled={off} label={label} onClick={fn} />
  );
  return (
    <div
      role="region"
      aria-label={i18n._("Queued messages")}
      className="mb-1.5 flex flex-col gap-1"
    >
      {p.items.map((item, idx) => {
        const preview =
          item.text ||
          [
            item.imageCount &&
              i18n._("{count, plural, one {# image} other {# images}}", { count: item.imageCount }),
            item.referenceCount &&
              i18n._("{count, plural, one {# reference} other {# references}}", {
                count: item.referenceCount,
              }),
          ]
            .filter(Boolean)
            .join(" · ");
        const steer = item.mode === "steer";
        const Icon = steer ? ZapIcon : CornerDownRightIcon;
        const multi = p.items.length > 1;
        const buttons = [
          !steer && p.canSteer && [ZapIcon, i18n._("Steer now"), false, promote(item.id)],
          multi && [ArrowUpIcon, i18n._("Move up"), idx === 0, move(item.id, "up")],
          multi && [
            ArrowDownIcon,
            i18n._("Move down"),
            idx === p.items.length - 1,
            move(item.id, "down"),
          ],
          [XIcon, i18n._("Cancel queued message"), false, cancel(item.id)],
        ].filter(Boolean) as QueueBtn[];
        return (
          <div
            key={item.id}
            className={cn(
              "flex min-w-0 items-center gap-1.5 rounded-lg border border-border/80 bg-card/80 px-2.5 py-1 text-xs",
              steer && "border-primary/40 bg-primary/5",
            )}
          >
            <Icon
              className={cn("size-3.5 shrink-0", steer ? "text-primary" : "text-muted-foreground")}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 truncate text-foreground">{preview}</span>
            <div className="flex shrink-0 items-center gap-0.5">{buttons.map(renderBtn)}</div>
          </div>
        );
      })}
    </div>
  );
}

function SelectionTaskAction({
  transcript,
  session,
}: {
  transcript: React.RefObject<HTMLDivElement | null>;
  session: Session;
}) {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const userId = useHarnessStore((s) => s.activeUserId);
  const [selection, setSelection] = useState<{ text: string; entry?: string }>();
  useEffect(() => {
    const update = () => {
      const selected = document.getSelection();
      if (!selected?.rangeCount || selected.isCollapsed) return setSelection(undefined);
      const range = selected.getRangeAt(0);
      if (!transcript.current?.contains(range.commonAncestorContainer))
        return setSelection(undefined);
      const start = range.startContainer;
      const element = start instanceof Element ? start : start.parentElement;
      const entry = element?.closest<HTMLElement>("[data-entry-id]")?.dataset.entryId;
      const text = selected.toString().trim();
      setSelection(text ? { text, entry } : undefined);
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [transcript]);
  if (!selection) return null;
  const create = () => {
    const path = `/agents/${session.agentId}/sessions/${session.id}${selection.entry ? `?entry=${encodeURIComponent(selection.entry)}` : ""}`;
    const description = `${selection.text}\n\n[${i18n._("Source conversation")}](${path})`;
    if (description.length > 40_000)
      return toast.error(i18n._("Select less text to fit the task brief."));
    const draftId = crypto.randomUUID();
    writeSessionDraft(draftStorageKey(userId, session.agentId, "new-issue", draftId), {
      title: "",
      description,
      criteria: "",
      priority: "normal",
    });
    navigate(`/agents/${session.agentId}/tasks/new`, {
      state: { draftId, sourceSessionId: session.id },
    });
  };
  return (
    <Button
      className="my-1 self-center"
      size="sm"
      variant="outline"
      onMouseDown={(event) => event.preventDefault()}
      onClick={create}
    >
      <PlusIcon data-icon="inline-start" />
      <Trans>Create task from selection</Trans>
    </Button>
  );
}

function MessageEditDialog({ mutations }: { mutations: ReturnType<typeof useMessageMutations> }) {
  const { i18n } = useLingui();
  const { editingMessage: value, setEditingMessage: setValue } = mutations;
  const isAssistant = value?.kind === "assistant";
  const images = value ? value.images.filter((i) => !value.removedKeys.has(i.key)) : [];
  const canCommit = Boolean(value && (value.draft.trim() || (!isAssistant && images.length > 0)));
  const save = async (submit: boolean) => {
    if (!value) return;
    const removedImageIndexes = value.images
      .filter((i) => value.removedKeys.has(i.key))
      .map((i) => i.removal.index);
    const ok = isAssistant
      ? await mutations.saveAssistantMessage(value.message, value.draft)
      : await mutations.saveUserMessage(value.message, value.draft, submit, {
          removedImageIndexes,
        });
    if (ok) setValue(null);
  };
  const desc = isAssistant
    ? i18n._(
        "Rewrites this assistant message in place. It won't rerun anything and only affects the next turn.",
      )
    : i18n._("Save updates the message only. Submit saves it and reruns from this point.");
  return (
    <Dialog open={value !== null} onOpenChange={(o) => !o && setValue(null)}>
      <DialogContent className={fullscreenDialogContentClass("sm:max-w-4xl")}>
        <DialogHeader className="shrink-0 pr-8 text-left">
          <DialogTitle className="text-base sm:text-lg">
            {isAssistant ? i18n._("Edit assistant message") : i18n._("Edit message")}
          </DialogTitle>
          <DialogDescription className="text-xs sm:text-sm">{desc}</DialogDescription>
        </DialogHeader>
        <Textarea
          autoFocus
          className="min-h-0 flex-1 resize-none overflow-y-auto text-base sm:max-h-[60vh] sm:min-h-36 sm:flex-none sm:resize-y"
          value={value?.draft ?? ""}
          onChange={(e) => value && setValue({ ...value, draft: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canCommit) {
              e.preventDefault();
              void save(!isAssistant);
            }
          }}
        />
        {!isAssistant && images.length > 0 && value && (
          <div className="flex shrink-0 flex-wrap gap-2">
            {images.map((img) => (
              <div key={img.key} className="relative">
                <img
                  className="size-20 rounded-md border object-cover"
                  src={img.src}
                  alt={img.label}
                />
                <IconBtn
                  icon={XIcon}
                  variant="secondary"
                  size="icon-xs"
                  className="absolute -right-2 -top-2 rounded-full border shadow-xs"
                  label={i18n._("Remove {label}", { label: img.label })}
                  onClick={() =>
                    setValue({ ...value, removedKeys: new Set(value.removedKeys).add(img.key) })
                  }
                />
              </div>
            ))}
          </div>
        )}
        <DialogFooter className="shrink-0">
          <Button variant="outline" onClick={() => setValue(null)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            variant={isAssistant ? undefined : "outline"}
            disabled={!canCommit}
            onClick={() => void save(false)}
          >
            <Trans>Save</Trans>
          </Button>
          {!isAssistant && (
            <Button disabled={!canCommit} onClick={() => void save(true)}>
              <Trans>Submit</Trans>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
