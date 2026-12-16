import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import {
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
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
import { Link, useSearchParams } from "react-router-dom";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  getUserRequestReceipt,
  type AgentConfig,
  type MessageReference,
  type ModelRef,
  type ProviderConfig,
  type QueuedInputItem,
  type Session,
  type UserMessageEditOptions,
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
import { useMessageMutations, type MessageEditState } from "@/hooks/use-message-mutations";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useModelSelection, useSessionAgent } from "@/hooks/use-session-agent";
import { useMediaQuery } from "@/hooks/use-ui-helpers";
import { confirmAction } from "@/lib/action-dialogs";
import { api } from "@/lib/api";
import { errorMessage, showError } from "@/lib/errors";
import { takePendingPrompt } from "@/lib/pending-prompts";
import { draftStorageKey } from "@/lib/session-draft";
import { cn } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";

export function PiChat({
  agentConfig,
  session,
  modelRef,
  modelRefs,
  providerConfigs,
  collapseRunDetails,
  onStreamingChange,
  browserRequest,
  headerActionsTarget,
}: {
  agentConfig: AgentConfig;
  session: Session;
  modelRef: ModelRef;
  modelRefs: ModelRef[];
  providerConfigs: ProviderConfig[];
  collapseRunDetails?: boolean;
  onStreamingChange?: (streaming: boolean, hasStreamed: boolean) => void;
  browserRequest?: ReactNode;
  headerActionsTarget?: HTMLElement | null;
}) {
  const { i18n } = useLingui();
  const wideHeader = useMediaQuery("(min-width: 48rem)");
  const [searchParams] = useSearchParams();
  const entryAnchor = searchParams.get("entry");
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const activeUserId = useHarnessStore((s) => s.activeUserId);
  const hasStreamedRef = useRef(false);
  const inputDraftRef = useRef("");
  const referencesDraftRef = useRef<MessageReference[]>([]);
  const suggestMessage = useCallback((text: string) => chatInputRef.current?.suggestText(text), []);
  const [atBottom, setAtBottom] = useState(true);
  const [modelDialogOpen, setModelDialogOpen] = useState(false);
  const [dismissedHomeErrors, setDismissedHomeErrors] = useState<string[]>([]);

  const { agent, agentRef, resolvedModel, sendMessage, sessionRef, snapshot } = useSessionAgent(
    agentConfig,
    session,
    modelRef,
  );
  const homeStatus = useRemoteResource({
    key: `home-status:${session.id}`,
    enabled: Boolean(session.home),
    load: (signal) => api.homeStatus(agentConfig.id, signal),
    topics: ["homes"],
  });
  const homeError = homeStatus.data?.events.find(
    (e) => e.error && !dismissedHomeErrors.includes(e.id),
  );

  const queuedItems = useMemo<QueuedInputItem[]>(() => {
    if (!session.home || !homeStatus.data?.events.length) return snapshot.queuedInputs;
    return [
      ...snapshot.queuedInputs,
      ...homeStatus.data.events
        .filter((e) => e.kind === "input" && (e.status === "queued" || e.status === "preparing"))
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((e) => ({
          id: e.id,
          mode: "followUp" as const,
          text: e.preview ?? "",
          ...(e.imageCount ? { imageCount: e.imageCount } : {}),
          ...(e.referenceCount ? { referenceCount: e.referenceCount } : {}),
        })),
    ];
  }, [homeStatus.data?.events, session.home, snapshot.queuedInputs]);

  const runQueuedOp = (op: () => Promise<unknown>, errorLabel: string) =>
    void op()
      .then(() => {
        if (session.home) homeStatus.refresh();
      })
      .catch((e) => showError(errorLabel, e));

  useEffect(() => {
    const home = homeStatus.data?.home;
    const observedAt = sessionRef.current.observedAt;
    if (
      session.home &&
      home &&
      observedAt &&
      atBottom &&
      !snapshot.historyOnly &&
      !document.hidden &&
      document.hasFocus() &&
      home.lastReadAt < home.activityAt &&
      observedAt >= home.activityAt
    ) {
      void api.readHome(agentConfig.id, observedAt).catch(() => undefined);
    }
  }, [
    agentConfig.id,
    atBottom,
    homeStatus.data,
    session.home,
    sessionRef,
    snapshot.historyOnly,
    snapshot.messages,
  ]);

  useEffect(() => {
    if (agent && entryAnchor)
      void agent
        .openEntry(entryAnchor)
        .catch((e) => showError(i18n._("Unable to open the earlier message"), e));
  }, [agent, entryAnchor, i18n]);

  const mutations = useMessageMutations(agentRef, sessionRef);
  const modelSelection = useModelSelection({
    agent,
    agentRef,
    modelRef,
    resolvedModel,
    session,
    snapshot,
  });

  useEffect(() => {
    if (!agent || session.issueId) return;
    const pending = takePendingPrompt(session.id);
    if (!pending) return;
    void sendMessage(pending.text, pending.images, pending.references).then((res) => {
      if (
        res.status !== "rejected" ||
        inputDraftRef.current.length ||
        referencesDraftRef.current.length
      )
        return;
      inputDraftRef.current = pending.text;
      referencesDraftRef.current = pending.references ?? [];
      chatInputRef.current?.insertText(pending.text, pending.references);
    });
  }, [agent, sendMessage, session.id, session.issueId]);

  useEffect(() => {
    if (snapshot.isStreaming) hasStreamedRef.current = true;
    onStreamingChange?.(snapshot.isStreaming, hasStreamedRef.current);
  }, [onStreamingChange, snapshot.isStreaming]);

  const waiting = snapshot.userRequests.filter(
    (r) => r.status === "pending" || r.delivery === "pending",
  );
  const receiptIds = new Set(snapshot.messages.map((m) => getUserRequestReceipt(m)?.requestId));
  const pendingSecretDelivery = waiting.filter(
    (r) => r.kind === "secret" && r.status !== "pending" && !receiptIds.has(r.id),
  );
  const requestsAtComposer = waiting.filter((r) => r.kind !== "secret" || r.status === "pending");
  const respondedSecrets = new Map(
    snapshot.userRequests
      .filter((r) => r.kind === "secret" && r.status !== "pending")
      .map((r) => [r.id, r] as const),
  );
  const requestCards = (requests: typeof snapshot.userRequests) =>
    requests.length && !session.issueId ? (
      <UserRequestCards
        requests={requests}
        disabled={snapshot.isStreaming}
        canManageAgentSecrets={activeUserId === agentConfig.ownerUserId}
        sharedAgent={Boolean(agentConfig.shared)}
        onChanged={() => agent!.refreshConnection()}
        onContinue={() => agent!.resume()}
      />
    ) : null;

  const emptyHome = Boolean(
    session.home &&
    !snapshot.messages.length &&
    !snapshot.olderCursor &&
    !snapshot.historyOnly &&
    !snapshot.isStreaming &&
    !snapshot.streamingMessage &&
    !snapshot.hasPendingWork &&
    !queuedItems.length &&
    !waiting.length &&
    !searchParams.has("subtask"),
  );
  const homeBusy = snapshot.isStreaming || snapshot.hasPendingWork || queuedItems.length > 0;
  const homeCommands = session.home
    ? [
        {
          name: "stop",
          label: i18n._("Stop Home"),
          icon: SquareIcon,
          disabled: !homeBusy,
          showInHeader: homeBusy,
          onSelect: () => void agent?.abort(),
        },
        {
          name: "new",
          label: i18n._("New context"),
          icon: PlusIcon,
          disabled: homeBusy,
          showInHeader: !emptyHome,
          onSelect: () =>
            void api
              .resetHome(agentConfig.id)
              .then(() => agent?.refreshConnection())
              .catch((e) => showError(i18n._("Unable to start a new context"), e)),
        },
        {
          name: "clear",
          label: i18n._("Clear history"),
          icon: EraserIcon,
          disabled: homeBusy,
          showInHeader: !emptyHome,
          onSelect: () =>
            void confirmAction({
              title: i18n._("Clear Home history?"),
              description: i18n._(
                "This removes the conversation history from Home. Saved memory, tasks, and schedules are kept.",
              ),
              actionLabel: i18n._("Clear history"),
            }).then((ok) => {
              if (ok)
                void api
                  .clearHome(agentConfig.id)
                  .then(() => agent?.refreshConnection())
                  .catch((e) => showError(i18n._("Unable to clear history"), e));
            }),
        },
      ]
    : [];

  const homeActions = session.home && (
    <>
      <HomeMemoryPanel key={`${activeUserId}:${agentConfig.id}`} agentId={agentConfig.id} />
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
        .map((c) => (
          <ActionBtn
            key={c.name}
            icon={c.icon}
            label={c.label}
            disabled={c.disabled}
            onClick={c.onSelect}
          />
        ))}
    </>
  );

  const readOnly = Boolean(session.issueId || snapshot.historyOnly);
  const pendingSecretCards = requestCards(pendingSecretDelivery);
  const renderKey = `${snapshot.messages.length}:${snapshot.streamingMessage?.timestamp ?? ""}:${snapshot.isStreaming ? "streaming" : "idle"}`;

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
            onDismiss={() => {
              setDismissedHomeErrors((c) => [...c, homeError.id]);
              void api
                .dismissHomeError(agentConfig.id, homeError.id)
                .then(homeStatus.refresh)
                .catch((e) => showError(i18n._("Unable to dismiss the error"), e));
            }}
          />
        )}
        {homeActions &&
          (wideHeader && headerActionsTarget ? (
            createPortal(homeActions, headerActionsTarget)
          ) : (
            <div className="flex justify-end border-b px-4 py-1">{homeActions}</div>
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
        {snapshot.connection.status === "reconnecting" ? (
          <ChatErrorNotice
            message={`${i18n._("Connection lost.")} ${snapshot.connection.message}`}
            reconnecting
          />
        ) : snapshot.errorMessage ? (
          <ChatErrorNotice
            message={snapshot.errorMessage}
            onDismiss={() => agent?.dismissError()}
          />
        ) : null}
        {snapshot.contextPressure && <ContextPressureNotice pressure={snapshot.contextPressure} />}
        {!session.issueId && snapshot.hasPendingWork && !snapshot.isStreaming && (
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
            <Button variant="outline" size="sm" onClick={() => void agent?.resume()}>
              <Trans>Resume</Trans>
            </Button>
            <Button variant="outline" size="sm" onClick={() => void agent?.abort()}>
              <Trans>Stop</Trans>
            </Button>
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
                highlightSyncKey={snapshot.messages}
                isStreaming={snapshot.isStreaming}
                empty={emptyHome}
                onAtBottomChange={setAtBottom}
                onLoadEarlier={
                  snapshot.olderCursor
                    ? () =>
                        agent
                          .loadOlder()
                          .catch((e) => showError(i18n._("Unable to load history"), e))
                    : undefined
                }
                onLoadLatest={
                  snapshot.olderCursor || snapshot.loadedEarlier || snapshot.historyOnly
                    ? () =>
                        agent
                          .refreshConnection()
                          .catch((e) => showError(i18n._("Unable to load the latest messages"), e))
                    : undefined
                }
              >
                {(activeHighlightId) => (
                  <>
                    {emptyHome && <ChatWelcome agent={agentConfig} />}
                    <ChatMessages
                      agentId={agentConfig.id}
                      sessionId={session.id}
                      messages={snapshot.messages}
                      messageEntryIds={snapshot.messageEntryIds}
                      highlightedEntryId={activeHighlightId}
                      streamingMessage={snapshot.streamingMessage}
                      pendingToolCalls={snapshot.pendingToolCalls}
                      nestedTools={snapshot.nestedTools}
                      isStreaming={snapshot.isStreaming}
                      collapseRunDetails={collapseRunDetails}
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
              <AgentRequestArea>
                {requestsAtComposer.length || browserRequest ? (
                  <>
                    {requestCards(requestsAtComposer)}
                    {browserRequest}
                  </>
                ) : null}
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
                      items={queuedItems}
                      canSteer={snapshot.isStreaming}
                      onPromote={(id) =>
                        runQueuedOp(
                          () => api.promoteQueuedSessionInput(session.id, id),
                          i18n._("Unable to steer with queued message"),
                        )
                      }
                      onMove={(id, dir) =>
                        runQueuedOp(
                          () => api.moveQueuedSessionInput(session.id, id, dir),
                          i18n._("Unable to reorder queued message"),
                        )
                      }
                      onCancel={(id) =>
                        runQueuedOp(
                          () => api.cancelQueuedSessionInput(session.id, id),
                          i18n._("Unable to cancel queued message"),
                        )
                      }
                    />
                    <ChatInput
                      draftKey={draftStorageKey(activeUserId, "session", session.id)}
                      agentId={agentConfig.id}
                      sessionId={session.id}
                      canReadFiles={agentConfig.permissions.read}
                      canWriteFiles={agentConfig.permissions.write}
                      initialReferences={referencesDraftRef.current}
                      onReferencesChange={(r) => {
                        referencesDraftRef.current = r;
                      }}
                      ref={chatInputRef}
                      autoFocus={emptyHome}
                      textareaClassName={emptyHome ? "min-h-20" : undefined}
                      leadingActions={
                        <AgentCommandPalette
                          agent={agentConfig}
                          onInsert={(t) => {
                            inputDraftRef.current = t;
                            chatInputRef.current?.insertText(t);
                          }}
                          systemCommands={homeCommands}
                        />
                      }
                      currentModel={snapshot.model}
                      thinkingLevel={snapshot.thinkingLevel}
                      isStreaming={snapshot.isStreaming}
                      allowQueueWhileStreaming={!session.issueId}
                      initialValue={inputDraftRef.current}
                      onDraftChange={(v) => {
                        inputDraftRef.current = v;
                      }}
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
        modelRefs={modelRefs}
        providerConfigs={providerConfigs}
        selectedModelRefId={session.modelRefId}
        onSelect={(next) => {
          setModelDialogOpen(false);
          void modelSelection.selectModel(next);
        }}
      />
      <MessageEditDialog
        value={mutations.editingMessage}
        onChange={mutations.setEditingMessage}
        onSave={async (edit, submit, removals) =>
          edit.kind === "assistant"
            ? mutations.saveAssistantMessage(edit.message, edit.draft)
            : mutations.saveUserMessage(edit.message, edit.draft, submit, removals)
        }
      />
    </WorkspaceFileLinkAgentContext>
  );
}

function ChatErrorNotice({
  message,
  onDismiss,
  reconnecting = false,
}: {
  message: string;
  onDismiss?: () => void;
  reconnecting?: boolean;
}) {
  const { i18n } = useLingui();
  const Icon = reconnecting ? Loader2Icon : AlertCircleIcon;
  return (
    <div
      role="alert"
      aria-live="assertive"
      className={`flex items-start gap-2 border-b px-4 py-2 text-sm ${reconnecting ? "bg-muted text-muted-foreground" : "bg-destructive/10 text-destructive"}`}
    >
      <Icon className={cn("mt-0.5 size-4 shrink-0", reconnecting && "animate-spin")} />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {!reconnecting && onDismiss && (
        <IconBtn
          icon={XIcon}
          size="icon-xs"
          label={i18n._("Dismiss error")}
          className="-mr-1 shrink-0"
          onClick={onDismiss}
        />
      )}
    </div>
  );
}

function ComposeQueue({
  items,
  canSteer,
  onPromote,
  onMove,
  onCancel,
}: {
  items: readonly QueuedInputItem[];
  canSteer: boolean;
  onPromote: (id: string) => void;
  onMove: (id: string, dir: "up" | "down") => void;
  onCancel: (id: string) => void;
}) {
  const { i18n } = useLingui();
  if (!items.length) return null;
  return (
    <div
      role="region"
      aria-label={i18n._("Queued messages")}
      className="mb-1.5 flex flex-col gap-1"
    >
      {items.map((item, idx) => {
        const preview =
          item.text ||
          [
            item.imageCount
              ? i18n._("{count, plural, one {# image} other {# images}}", {
                  count: item.imageCount,
                })
              : "",
            item.referenceCount
              ? i18n._("{count, plural, one {# reference} other {# references}}", {
                  count: item.referenceCount,
                })
              : "",
          ]
            .filter(Boolean)
            .join(" · ");
        return (
          <div
            key={item.id}
            className={cn(
              "flex min-w-0 items-center gap-1.5 rounded-lg border border-border/80 bg-card/80 px-2.5 py-1 text-xs",
              item.mode === "steer" && "border-primary/40 bg-primary/5",
            )}
          >
            {item.mode === "steer" ? (
              <ZapIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <CornerDownRightIcon
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            )}
            <span className="min-w-0 flex-1 truncate text-foreground">{preview}</span>
            <div className="flex shrink-0 items-center gap-0.5">
              {item.mode === "followUp" && canSteer && (
                <IconBtn
                  icon={ZapIcon}
                  size="icon-xs"
                  label={i18n._("Steer now")}
                  onClick={() => onPromote(item.id)}
                />
              )}
              {items.length > 1 && (
                <IconBtn
                  icon={ArrowUpIcon}
                  size="icon-xs"
                  disabled={idx === 0}
                  label={i18n._("Move up")}
                  onClick={() => onMove(item.id, "up")}
                />
              )}
              {items.length > 1 && (
                <IconBtn
                  icon={ArrowDownIcon}
                  size="icon-xs"
                  disabled={idx === items.length - 1}
                  label={i18n._("Move down")}
                  onClick={() => onMove(item.id, "down")}
                />
              )}
              <IconBtn
                icon={XIcon}
                size="icon-xs"
                label={i18n._("Cancel queued message")}
                onClick={() => onCancel(item.id)}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function MessageEditDialog({
  value,
  onChange,
  onSave,
}: {
  value: MessageEditState | null;
  onChange: (v: MessageEditState | null) => void;
  onSave: (
    v: MessageEditState,
    submit: boolean,
    removals: UserMessageEditOptions,
  ) => Promise<boolean>;
}) {
  const { i18n } = useLingui();
  const images = value ? value.images.filter((i) => !value.removedKeys.has(i.key)) : [];
  const canCommit = Boolean(
    value && (value.draft.trim() || (value.kind === "user" && images.length > 0)),
  );
  const save = async (submit: boolean) => {
    if (!value) return;
    const removedImageIndexes = value.images
      .filter((i) => value.removedKeys.has(i.key))
      .map((i) => i.removal.index);
    if (await onSave(value, submit, { removedImageIndexes })) onChange(null);
  };
  return (
    <Dialog open={value !== null} onOpenChange={(o) => !o && onChange(null)}>
      <DialogContent className={fullscreenDialogContentClass("sm:max-w-4xl")}>
        <DialogHeader className="shrink-0 pr-8 text-left">
          <DialogTitle className="text-base sm:text-lg">
            {value?.kind === "assistant"
              ? i18n._("Edit assistant message")
              : i18n._("Edit message")}
          </DialogTitle>
          <DialogDescription className="text-xs sm:text-sm">
            {value?.kind === "assistant"
              ? i18n._(
                  "Rewrites this assistant message in place. It won't rerun anything and only affects the next turn.",
                )
              : i18n._(
                  "Save updates the message only. Submit saves it and reruns from this point.",
                )}
          </DialogDescription>
        </DialogHeader>
        <Textarea
          autoFocus
          className="min-h-0 flex-1 resize-none overflow-y-auto text-base sm:max-h-[60vh] sm:min-h-36 sm:flex-none sm:resize-y"
          value={value?.draft ?? ""}
          onChange={(e) => value && onChange({ ...value, draft: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canCommit) {
              e.preventDefault();
              void save(value?.kind === "user");
            }
          }}
        />
        {value?.kind === "user" && images.length > 0 && (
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
                    onChange({ ...value, removedKeys: new Set(value.removedKeys).add(img.key) })
                  }
                />
              </div>
            ))}
          </div>
        )}
        <DialogFooter className="shrink-0">
          <Button variant="outline" onClick={() => onChange(null)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            variant={value?.kind === "assistant" ? undefined : "outline"}
            disabled={!canCommit}
            onClick={() => void save(false)}
          >
            <Trans>Save</Trans>
          </Button>
          {value?.kind !== "assistant" && (
            <Button disabled={!canCommit} onClick={() => void save(true)}>
              <Trans>Submit</Trans>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
