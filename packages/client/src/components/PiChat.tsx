import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { EraserIcon, PlayIcon, PlusIcon, SquareIcon } from "lucide-react";
import { createPortal } from "react-dom";
import { TaskSubtasks } from "@/components/tasks/TaskSubtasks";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { confirmAction } from "@/lib/action-dialogs";
import { errorMessage, showError } from "@/lib/errors";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AgentCommandPalette } from "@/components/harness/AgentCommandPalette";
import type { ChatInputHandle } from "@/components/chat/ChatInput";
import { ChatErrorNotice } from "@/components/chat/ChatErrorNotice";
import { ChatWelcome } from "@/components/chat/ChatWelcome";
import { ChatPanel } from "@/components/chat/ChatPanel";
import { UserRequestCards } from "@/components/chat/UserRequestCards";
import { useHarnessStore } from "@/store/harness-store";
import { ContextPressureNotice } from "@/components/chat/ContextPressureNotice";
import { WorkspaceFileLinkAgentContext } from "@/components/chat/workspace-file-links";
import { MessageEditDialog } from "@/components/chat/MessageEditDialog";
import { ModelCommandDialog } from "@/components/chat/ModelCommandDialog";
import { HomeMemoryPanel } from "@/components/harness/HomeMemoryPanel";
import { useMessageMutations } from "@/hooks/use-message-mutations";
import { useModelSelection } from "@/hooks/use-model-selection";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useSessionAgent } from "@/hooks/use-session-agent";
import { takePendingPrompt } from "@/lib/pending-prompts";
import { getUserRequestReceipt } from "@carmel-agent/shared";
import type {
  AgentConfig,
  ModelRef,
  ProviderConfig,
  QueuedInputItem,
  Session,
  MessageReference,
} from "@carmel-agent/shared";

type PiChatProps = {
  agentConfig: AgentConfig;
  session: Session;
  modelRef: ModelRef;
  modelRefs: ModelRef[];
  providerConfigs: ProviderConfig[];
  /** See `ChatMessages`: folds each run's working away behind a row of its own. */
  collapseRunDetails?: boolean;
  /** Told when a run starts or ends, for views that show run state outside the chat. */
  onStreamingChange?: (streaming: boolean, hasStreamed: boolean) => void;
  browserRequest?: ReactNode;
  /** Header slot that hosts Home's actions on wide screens instead of a row of their own. */
  headerActionsTarget?: HTMLElement | null;
};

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
}: PiChatProps) {
  const { i18n } = useLingui();
  const wideHeader = useMediaQuery("(min-width: 48rem)");
  const [searchParams] = useSearchParams();
  const entryAnchor = searchParams.get("entry");
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const activeUserId = useHarnessStore((state) => state.activeUserId);
  const hasStreamedRef = useRef(false);
  const inputDraftRef = useRef("");
  const referencesDraftRef = useRef<MessageReference[]>([]);
  const [atBottom, setAtBottom] = useState(true);
  const [modelDialogOpen, setModelDialogOpen] = useState(false);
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
  const [dismissedHomeErrors, setDismissedHomeErrors] = useState<string[]>([]);
  const homeError = homeStatus.data?.events.find(
    (event) => event.error && !dismissedHomeErrors.includes(event.id),
  );
  const homeQueuedItems = useMemo<QueuedInputItem[]>(() => {
    if (!session.home || !homeStatus.data?.events.length) return [];
    return [...homeStatus.data.events]
      .filter(
        (event) =>
          event.kind === "input" && (event.status === "queued" || event.status === "preparing"),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((event) => ({
        id: event.id,
        mode: "followUp" as const,
        text: event.preview ?? "",
        ...(event.imageCount ? { imageCount: event.imageCount } : {}),
        ...(event.referenceCount ? { referenceCount: event.referenceCount } : {}),
      }));
  }, [homeStatus.data?.events, session.home]);
  const queuedItems = useMemo<QueuedInputItem[]>(() => {
    if (!session.home) return snapshot.queuedInputs;
    return [...snapshot.queuedInputs, ...homeQueuedItems];
  }, [homeQueuedItems, session.home, snapshot.queuedInputs]);
  const queued = queuedItems.length;
  const promoteQueued = useCallback(
    (itemId: string) => {
      void api
        .promoteQueuedSessionInput(session.id, itemId)
        .then(() => {
          if (session.home) homeStatus.refresh();
        })
        .catch((error) => showError(i18n._("Unable to steer with queued message"), error));
    },
    [homeStatus, i18n, session.home, session.id],
  );
  const moveQueued = useCallback(
    (itemId: string, direction: "up" | "down") => {
      void api
        .moveQueuedSessionInput(session.id, itemId, direction)
        .then(() => {
          if (session.home) homeStatus.refresh();
        })
        .catch((error) => showError(i18n._("Unable to reorder queued message"), error));
    },
    [homeStatus, i18n, session.home, session.id],
  );
  const cancelQueued = useCallback(
    (itemId: string) => {
      void api
        .cancelQueuedSessionInput(session.id, itemId)
        .then(() => {
          if (session.home) homeStatus.refresh();
        })
        .catch((error) => showError(i18n._("Unable to cancel queued message"), error));
    },
    [homeStatus, i18n, session.home, session.id],
  );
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
    )
      // Marking Home read is best-effort; never surface it as an unhandled rejection.
      void api.readHome(agentConfig.id, observedAt).catch(() => undefined);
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
        .catch((error) => showError(i18n._("Unable to open the earlier message"), error));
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

  /* A session made from the new-session composer arrives with its first
     message still to send. A rejection puts the text back in the composer, as
     a failed send from the composer itself would. */
  useEffect(() => {
    if (!agent || session.issueId) return;
    const pending = takePendingPrompt(session.id);
    if (!pending) return;
    void sendMessage(pending.text, pending.images, pending.references).then((outcome) => {
      if (
        outcome.status !== "rejected" ||
        inputDraftRef.current.length > 0 ||
        referencesDraftRef.current.length > 0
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

  const insertCommandText = (text: string) => {
    inputDraftRef.current = text;
    chatInputRef.current?.insertText(text);
  };
  const waiting = snapshot.userRequests.filter(
    (request) => request.status === "pending" || request.delivery === "pending",
  );
  const receiptIds = new Set(
    snapshot.messages.map((message) => getUserRequestReceipt(message)?.requestId),
  );
  const pendingSecretDelivery = waiting.filter(
    (request) =>
      request.kind === "secret" && request.status !== "pending" && !receiptIds.has(request.id),
  );
  const requestsAtComposer = waiting.filter(
    (request) => request.kind !== "secret" || request.status === "pending",
  );
  const respondedSecrets = useMemo(
    () =>
      new Map(
        snapshot.userRequests
          .filter((request) => request.kind === "secret" && request.status !== "pending")
          .map((request) => [request.id, request] as const),
      ),
    [snapshot.userRequests],
  );
  const requestCards = useCallback(
    (requests: typeof snapshot.userRequests) =>
      requests.length && !session.issueId ? (
        <UserRequestCards
          requests={requests}
          disabled={snapshot.isStreaming}
          canManageAgentSecrets={activeUserId === agentConfig.ownerUserId}
          sharedAgent={Boolean(agentConfig.shared)}
          onChanged={() => agent!.refreshConnection()}
          onContinue={() => agent!.resume()}
        />
      ) : null,
    [
      activeUserId,
      agent,
      agentConfig.ownerUserId,
      agentConfig.shared,
      session.issueId,
      snapshot.isStreaming,
    ],
  );
  const renderCompletedSecret = useCallback(
    (requestId: string) => {
      const request = respondedSecrets.get(requestId);
      return request ? requestCards([request]) : null;
    },
    [respondedSecrets, requestCards],
  );

  const emptyHome = Boolean(
    session.home &&
    !snapshot.messages.length &&
    !snapshot.olderCursor &&
    !snapshot.historyOnly &&
    !snapshot.isStreaming &&
    !snapshot.streamingMessage &&
    !snapshot.hasPendingWork &&
    !queued &&
    !waiting.length &&
    !searchParams.has("subtask"),
  );
  const homeBusy = snapshot.isStreaming || snapshot.hasPendingWork || queued > 0;
  const startNewContext = () => {
    void api
      .resetHome(agentConfig.id)
      .then(() => agent?.refreshConnection())
      .catch((error) => showError(i18n._("Unable to start a new context"), error));
  };
  const clearConversation = async () => {
    if (
      !(await confirmAction({
        title: i18n._("Clear Home history?"),
        description: i18n._(
          "This removes the conversation history from Home. Saved memory, tasks, and schedules are kept.",
        ),
        actionLabel: i18n._("Clear history"),
      }))
    )
      return;
    await api
      .clearHome(agentConfig.id)
      .then(() => agent?.refreshConnection())
      .catch((error) => showError(i18n._("Unable to clear history"), error));
  };

  const homeActions = session.home ? (
    <>
      <HomeMemoryPanel key={`${activeUserId}:${agentConfig.id}`} agentId={agentConfig.id} />
      {homeStatus.data?.home?.paused ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void api
              .resumeHome(agentConfig.id)
              .then(homeStatus.refresh)
              .catch((error) => toast.error(errorMessage(error)))
          }
        >
          <PlayIcon data-icon="inline-start" />
          <Trans>Resume updates</Trans>
        </Button>
      ) : null}
      {homeBusy ? (
        <Button size="sm" variant="ghost" onClick={() => void agent?.abort()}>
          <SquareIcon data-icon="inline-start" />
          <Trans>Stop Home</Trans>
        </Button>
      ) : null}
      {!emptyHome ? (
        <Button size="sm" variant="ghost" disabled={homeBusy} onClick={startNewContext}>
          <PlusIcon data-icon="inline-start" />
          <Trans>New context</Trans>
        </Button>
      ) : null}
      {!emptyHome ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={homeBusy}
          onClick={() => void clearConversation()}
        >
          <EraserIcon data-icon="inline-start" />
          <Trans>Clear history</Trans>
        </Button>
      ) : null}
    </>
  ) : null;

  return (
    <WorkspaceFileLinkAgentContext value={agentConfig.id}>
      <div className="relative flex h-full min-h-0 flex-col">
        {!session.home || searchParams.has("subtask") ? (
          <div className="max-h-1/2 shrink-0 overflow-y-auto px-4">
            <TaskSubtasks sessionId={searchParams.get("subtaskSession") ?? session.id} />
          </div>
        ) : null}
        {session.home &&
        homeStatus.data?.deliveries.some((delivery) =>
          ["uncertain", "failed"].includes(delivery.status),
        ) ? (
          <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
            <Trans>
              An IM delivery needs attention. Check Integrations for its status before resending.
            </Trans>
          </p>
        ) : null}
        {session.home && homeError ? (
          <ChatErrorNotice
            message={homeError.error!}
            onDismiss={() => {
              setDismissedHomeErrors((current) => [...current, homeError.id]);
              void api
                .dismissHomeError(agentConfig.id, homeError.id)
                .then(homeStatus.refresh)
                .catch((error) => showError(i18n._("Unable to dismiss the error"), error));
            }}
          />
        ) : null}
        {homeActions ? (
          wideHeader && headerActionsTarget ? (
            createPortal(homeActions, headerActionsTarget)
          ) : (
            <div className="flex justify-end border-b px-4 py-1">{homeActions}</div>
          )
        ) : null}
        {session.issueId ? (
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
        ) : null}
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
        {snapshot.contextPressure ? (
          <ContextPressureNotice pressure={snapshot.contextPressure} />
        ) : null}
        {!session.issueId && snapshot.hasPendingWork && !snapshot.isStreaming ? (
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
        ) : null}
        {/* ChatPanel is `h-full`, so the notice takes its height from a sibling
            row rather than overlaying or squeezing the chat. */}
        <div className="min-h-0 flex-1">
          {agent ? (
            <ChatPanel
              agentId={agentConfig.id}
              sessionId={session.id}
              emptyState={emptyHome ? <ChatWelcome agent={agentConfig} /> : undefined}
              onAtBottomChange={setAtBottom}
              allowQueuedInput={!session.issueId}
              queuedInputs={queuedItems}
              onPromoteQueued={promoteQueued}
              onMoveQueued={moveQueued}
              onCancelQueued={cancelQueued}
              canReadFiles={agentConfig.permissions.read}
              canWriteFiles={agentConfig.permissions.write}
              initialReferences={referencesDraftRef.current}
              onReferencesChange={(references) => {
                referencesDraftRef.current = references;
              }}
              onLoadEarlier={
                snapshot.olderCursor
                  ? async () => {
                      try {
                        await agent.loadOlder();
                      } catch (error) {
                        showError(i18n._("Unable to load history"), error);
                      }
                    }
                  : undefined
              }
              onLoadLatest={
                snapshot.olderCursor || snapshot.loadedEarlier || snapshot.historyOnly
                  ? async () => {
                      try {
                        await agent.refreshConnection();
                      } catch (error) {
                        showError(i18n._("Unable to load the latest messages"), error);
                      }
                    }
                  : undefined
              }
              readOnly={Boolean(session.issueId || snapshot.historyOnly)}
              waitingForAnswer={waiting.length > 0}
              requestCards={
                requestsAtComposer.length || browserRequest ? (
                  <>
                    {requestCards(requestsAtComposer)}
                    {browserRequest}
                  </>
                ) : undefined
              }
              pendingSecretCards={requestCards(pendingSecretDelivery)}
              renderCompletedSecret={renderCompletedSecret}
              scrollResetKey={session.id}
              messages={snapshot.messages}
              messageEntryIds={snapshot.messageEntryIds}
              highlightedEntryId={entryAnchor ?? undefined}
              streamingMessage={snapshot.streamingMessage}
              pendingToolCalls={snapshot.pendingToolCalls}
              nestedTools={snapshot.nestedTools}
              isStreaming={snapshot.isStreaming}
              collapseRunDetails={collapseRunDetails}
              currentModel={snapshot.model}
              thinkingLevel={snapshot.thinkingLevel}
              inputRef={chatInputRef}
              inputLeadingActions={
                <AgentCommandPalette
                  agent={agentConfig}
                  onInsert={insertCommandText}
                  systemCommands={
                    session.home
                      ? [
                          {
                            name: "new",
                            label: i18n._("New context"),
                            icon: PlusIcon,
                            disabled: homeBusy,
                            onSelect: startNewContext,
                          },
                          {
                            name: "clear",
                            label: i18n._("Clear history"),
                            icon: EraserIcon,
                            disabled: homeBusy,
                            onSelect: () => void clearConversation(),
                          },
                          {
                            name: "stop",
                            label: i18n._("Stop Home"),
                            icon: SquareIcon,
                            disabled: !homeBusy,
                            onSelect: () => void agent.abort(),
                          },
                        ]
                      : []
                  }
                />
              }
              initialInput={inputDraftRef.current}
              onInputDraftChange={(value) => {
                inputDraftRef.current = value;
              }}
              onThinkingLevelChange={modelSelection.setThinkingLevel}
              onSend={sendMessage}
              onAbort={() => void agent.abort()}
              onModelSelect={() => setModelDialogOpen(true)}
              onEditMessage={mutations.editMessage}
              onRetryMessage={mutations.retryFromMessage}
              onForkMessage={mutations.forkFromMessage}
            />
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
        onSelect={(nextModelRef) => {
          setModelDialogOpen(false);
          void modelSelection.selectModel(nextModelRef);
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
