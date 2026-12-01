import { Trans } from "@lingui/react/macro";
import { useHarnessStore } from "@/store/harness-store";
import { cn } from "@/lib/utils";
import { draftStorageKey } from "@/lib/session-draft";
import { attachWebKitScrollAnchor, isAnchorScrolling } from "@/lib/scroll-anchor";
import type {
  AgentMessage,
  Api,
  ImageContent,
  Model,
  ThinkingLevel,
} from "@carmel-agent/shared/pi";
import type { NestedToolSlot, MessageReference, QueuedInputItem } from "@carmel-agent/shared";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import type { PromptOutcome } from "@/lib/remote-agent";
import { Button } from "@/components/ui/button";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { ChatMessages } from "./ChatMessages";
import { ComposeQueue } from "./ComposeQueue";
import { AgentRequestArea } from "./AgentRequestCard";

type ChatPanelProps = {
  agentId: string;
  sessionId: string;
  canReadFiles: boolean;
  canWriteFiles: boolean;
  initialReferences?: MessageReference[];
  onReferencesChange?: (references: MessageReference[]) => void;
  readOnly?: boolean;
  emptyState?: ReactNode;
  allowQueuedInput?: boolean;
  queuedInputs?: readonly QueuedInputItem[];
  onPromoteQueued?: (id: string) => void;
  onMoveQueued?: (id: string, direction: "up" | "down") => void;
  onCancelQueued?: (id: string) => void;
  onAtBottomChange?: (atBottom: boolean) => void;
  onLoadEarlier?: () => Promise<void>;
  onLoadLatest?: () => Promise<void>;
  scrollResetKey: string;
  messages: AgentMessage[];
  messageEntryIds?: readonly string[];
  highlightedEntryId?: string;
  streamingMessage?: AgentMessage;
  pendingToolCalls: ReadonlySet<string>;
  nestedTools?: readonly NestedToolSlot[];
  isStreaming: boolean;
  collapseRunDetails?: boolean;
  currentModel: Model<Api>;
  thinkingLevel: ThinkingLevel;
  inputRef?: Ref<ChatInputHandle>;
  inputLeadingActions?: ReactNode;
  requestCards?: ReactNode;
  pendingSecretCards?: ReactNode;
  renderCompletedSecret?: (requestId: string) => ReactNode;
  waitingForAnswer?: boolean;
  initialInput?: string;
  onInputDraftChange?: (value: string) => void;
  onThinkingLevelChange: (level: ThinkingLevel) => void;
  onSend: (
    text: string,
    images?: ImageContent[],
    references?: MessageReference[],
    mode?: "followUp" | "steer",
  ) => Promise<PromptOutcome>;
  onAbort: () => void;
  onModelSelect: () => void;
  onEditMessage: (message: AgentMessage) => void;
  onRetryMessage: (message: AgentMessage) => void;
  onForkMessage: (message: AgentMessage) => void;
};

export function ChatPanel({
  agentId,
  sessionId,
  canReadFiles,
  canWriteFiles,
  initialReferences,
  onReferencesChange,
  readOnly,
  emptyState,
  allowQueuedInput,
  queuedInputs,
  onPromoteQueued,
  onMoveQueued,
  onCancelQueued,
  onAtBottomChange,
  onLoadEarlier,
  onLoadLatest,
  scrollResetKey,
  messages,
  messageEntryIds,
  highlightedEntryId,
  streamingMessage,
  pendingToolCalls,
  nestedTools,
  isStreaming,
  collapseRunDetails,
  currentModel,
  thinkingLevel,
  inputRef,
  inputLeadingActions,
  requestCards,
  pendingSecretCards,
  renderCompletedSecret,
  waitingForAnswer,
  initialInput,
  onInputDraftChange,
  onThinkingLevelChange,
  onSend,
  onAbort,
  onModelSelect,
  onEditMessage,
  onRetryMessage,
  onForkMessage,
}: ChatPanelProps) {
  const userId = useHarnessStore((state) => state.activeUserId);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);
  const scrolledAnchorRef = useRef<string | undefined>(undefined);
  const [activeHighlightId, setActiveHighlightId] = useState<string | undefined>(undefined);
  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
  }, []);
  const renderKey = useMemo(
    () =>
      `${messages.length}:${streamingMessage?.timestamp ?? ""}:${isStreaming ? "streaming" : "idle"}`,
    [isStreaming, messages.length, streamingMessage?.timestamp],
  );

  useLayoutEffect(() => {
    scrolledAnchorRef.current = undefined;
    if (highlightedEntryId) return;
    autoScrollRef.current = true;
    scrollToBottom();
    const frame = window.requestAnimationFrame(scrollToBottom);
    return () => window.cancelAnimationFrame(frame);
  }, [highlightedEntryId, scrollResetKey, scrollToBottom]);

  useEffect(() => {
    if (!highlightedEntryId) {
      scrolledAnchorRef.current = undefined;
      setActiveHighlightId(undefined);
      return;
    }
    if (scrolledAnchorRef.current === highlightedEntryId) return;
    setActiveHighlightId(highlightedEntryId);
    const container = scrollRef.current;
    if (!container) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(highlightedEntryId)
        : highlightedEntryId.replace(/["\\]/g, "\\$&");
    const target = container.querySelector<HTMLElement>(`[data-entry-id="${escaped}"]`);
    if (!target) return;
    scrolledAnchorRef.current = highlightedEntryId;
    autoScrollRef.current = false;
    const frame = window.requestAnimationFrame(() => {
      target.scrollIntoView({ block: "center", behavior: "auto" });
    });
    const timer = window.setTimeout(() => {
      setActiveHighlightId((current) => (current === highlightedEntryId ? undefined : current));
    }, 2500);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [activeHighlightId, highlightedEntryId, messageEntryIds, messages]);

  useEffect(() => {
    const scrollElement = scrollRef.current;
    const contentElement = contentRef.current;
    if (!scrollElement || !contentElement) return;

    const observer = new ResizeObserver(() => {
      if (autoScrollRef.current) scrollElement.scrollTop = scrollElement.scrollHeight;
    });
    observer.observe(contentElement);
    observer.observe(scrollElement);
    const detachAnchor = attachWebKitScrollAnchor(
      scrollElement,
      contentElement,
      () => !autoScrollRef.current,
    );
    return () => {
      observer.disconnect();
      detachAnchor();
    };
  }, []);

  useLayoutEffect(() => {
    if (autoScrollRef.current) scrollToBottom();
  }, [renderKey, scrollToBottom]);

  return (
    <div
      className={cn(
        "agent-chat-host flex h-full min-h-0 flex-col bg-background text-foreground",
        emptyState && "overflow-y-auto",
      )}
    >
      <div
        ref={scrollRef}
        data-chat-history
        className={cn(
          "min-h-0 flex-1 overflow-y-auto",
          emptyState && "mt-auto flex-none overflow-visible",
        )}
        onScroll={(event) => {
          const element = event.currentTarget;
          if (isAnchorScrolling(element)) return;
          const distanceFromBottom =
            element.scrollHeight - element.scrollTop - element.clientHeight;
          autoScrollRef.current = distanceFromBottom < 48;
          onAtBottomChange?.(autoScrollRef.current);
        }}
      >
        <div
          ref={contentRef}
          className="mx-auto flex w-full max-w-[var(--line-width)] min-w-0 flex-col px-2 pt-5 pb-4 sm:px-4"
        >
          {onLoadEarlier || onLoadLatest ? (
            <div className="flex justify-center gap-2 pb-3">
              {onLoadEarlier ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isStreaming}
                  onClick={() => {
                    const element = scrollRef.current;
                    const height = element?.scrollHeight ?? 0;
                    const top = element?.scrollTop ?? 0;
                    autoScrollRef.current = false;
                    void onLoadEarlier().then(() =>
                      requestAnimationFrame(() => {
                        if (element) element.scrollTop = top + element.scrollHeight - height;
                      }),
                    );
                  }}
                >
                  <Trans>Earlier messages</Trans>
                </Button>
              ) : null}
              {onLoadLatest ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    autoScrollRef.current = true;
                    void onLoadLatest().then(() => {
                      autoScrollRef.current = true;
                      scrollToBottom();
                      requestAnimationFrame(scrollToBottom);
                    });
                  }}
                >
                  <Trans>Latest messages</Trans>
                </Button>
              ) : null}
            </div>
          ) : null}
          {emptyState}
          <ChatMessages
            agentId={agentId}
            sessionId={sessionId}
            messages={messages}
            messageEntryIds={messageEntryIds}
            highlightedEntryId={activeHighlightId}
            streamingMessage={streamingMessage}
            pendingToolCalls={pendingToolCalls}
            nestedTools={nestedTools}
            isStreaming={isStreaming}
            collapseRunDetails={collapseRunDetails}
            renderCompletedSecret={renderCompletedSecret}
            onEditMessage={readOnly ? undefined : onEditMessage}
            onRetryMessage={readOnly ? undefined : onRetryMessage}
            onForkMessage={readOnly ? undefined : onForkMessage}
          />
          {pendingSecretCards ? <div className="py-3">{pendingSecretCards}</div> : null}
        </div>
      </div>
      <AgentRequestArea>{requestCards}</AgentRequestArea>
      {!readOnly ? (
        <div
          hidden={waitingForAnswer}
          className={cn(
            "shrink-0 px-3 pt-2 pb-[calc(0.75rem+var(--safe-bottom))] sm:px-4",
            emptyState && "mb-auto pb-6",
          )}
        >
          <div
            className={cn(
              "mx-auto w-full max-w-[var(--line-width)] min-w-0",
              emptyState && "px-1 sm:px-5",
            )}
          >
            {queuedInputs?.length ? (
              <ComposeQueue
                items={queuedInputs}
                canSteer={isStreaming}
                onPromote={onPromoteQueued}
                onMove={onMoveQueued}
                onCancel={onCancelQueued}
              />
            ) : null}
            <ChatInput
              draftKey={draftStorageKey(userId, "session", sessionId)}
              agentId={agentId}
              sessionId={sessionId}
              canReadFiles={canReadFiles}
              canWriteFiles={canWriteFiles}
              initialReferences={initialReferences}
              onReferencesChange={onReferencesChange}
              ref={inputRef}
              autoFocus={Boolean(emptyState)}
              textareaClassName={emptyState ? "min-h-20" : undefined}
              leadingActions={inputLeadingActions}
              currentModel={currentModel}
              thinkingLevel={thinkingLevel}
              isStreaming={isStreaming}
              allowQueueWhileStreaming={allowQueuedInput}
              initialValue={initialInput}
              onDraftChange={onInputDraftChange}
              onThinkingLevelChange={onThinkingLevelChange}
              onSend={onSend}
              onAbort={onAbort}
              onModelSelect={onModelSelect}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
