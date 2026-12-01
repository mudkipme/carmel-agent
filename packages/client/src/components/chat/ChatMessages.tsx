import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { AgentMessage } from "@carmel-agent/shared/pi";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { api } from "@/lib/api";
import { CollaborationActivity } from "./CollaborationActivity";
import type { CollaborationSummary, NestedToolSlot } from "@carmel-agent/shared";
import {
  getUserRequestReceipt,
  homeIssueUpdate,
  collaborationReply,
  type UserRequestReceipt,
} from "@carmel-agent/shared";

const userRequestTools = new Set(["ask_user_question", "request_secret"]);
import { CollaborationReplyCard } from "./CollaborationReplyCard";
import { HomeTaskCard } from "./HomeTaskCard";
import { Link, useLocation } from "react-router-dom";
import { subtaskLinkTarget } from "@/lib/subtask-navigation";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  KeyRoundIcon,
  MessageSquareTextIcon,
  AlertCircleIcon,
  BrainIcon,
  ChevronRightIcon,
  Loader2Icon,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import type {
  AssistantMessage as AssistantMessageType,
  ToolCall,
  ToolResultMessage,
} from "@carmel-agent/shared/pi";
import { Fragment, memo, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { MessageActions } from "./MessageActions";
import { MarkdownContent } from "./MarkdownContent";
import { ToolCallView } from "./ToolCallView";
import { ZoomableImage } from "./ZoomableImage";
import { MessageReferences } from "./MessageReferences";
import {
  buildToolResultsById,
  collaborationOriginIndex,
  formatUsage,
  getMessageImages,
  getMessageText,
  imageSrc,
  parseSkillInvocation,
} from "./chat-utils";

type ChatMessagesProps = {
  agentId?: string;
  sessionId?: string;
  messages: AgentMessage[];
  messageEntryIds?: readonly string[];
  highlightedEntryId?: string;
  streamingMessage?: AgentMessage;
  pendingToolCalls: ReadonlySet<string>;
  nestedTools?: readonly NestedToolSlot[];
  isStreaming: boolean;
  /**
   * Fold each run's working -- thinking, tool calls, and the remarks the agent
   * made along the way -- behind one row, leaving the answer it ended on.
   */
  collapseRunDetails?: boolean;
  renderCompletedSecret?: (requestId: string) => ReactNode;
  onEditMessage?: (message: AgentMessage) => void;
  onRetryMessage?: (message: AgentMessage) => void;
  onForkMessage?: (message: AgentMessage) => void;
};

/** A user message, or everything the agent did in answer to one. */
type MessageSegment =
  | { kind: "message"; message: AgentMessage; index: number }
  | { kind: "run"; messages: Array<{ message: AgentMessage; index: number }> };

type DisplayAssistantContentPart =
  | AssistantMessageType["content"][number]
  | {
      type: "image";
      data?: string;
      url?: string;
      mimeType: string;
    };

type MessagePresentation = { hideAnswer?: boolean; hideRunEnding?: boolean };

// Memoized (along with MessageItem below) so re-renders above the chat panel —
// and streaming deltas, which only touch the streaming message — don't re-render
// and re-parse the entire history. Handler props must stay referentially stable.
export const ChatMessages = memo(function ChatMessages({
  agentId,
  sessionId,
  messages,
  messageEntryIds,
  highlightedEntryId,
  streamingMessage,
  pendingToolCalls,
  nestedTools,
  isStreaming,
  collapseRunDetails = true,
  renderCompletedSecret,
  onEditMessage,
  onRetryMessage,
  onForkMessage,
}: ChatMessagesProps) {
  const location = useLocation();
  const collaborations = useRemoteResource({
    key: `collaborations:${agentId}:${sessionId}`,
    enabled: Boolean(agentId && sessionId),
    load: (signal) => api.getCollaborations(agentId!, signal),
    topics: ["sessions", "issues"],
  });
  const toolResultsById = useMemo(() => buildToolResultsById(messages), [messages]);
  const renderMessages =
    streamingMessage && streamingMessage.role !== "toolResult"
      ? [...messages, streamingMessage]
      : messages;

  const entryIdAt = (index: number) => {
    const id = index < messages.length ? messageEntryIds?.[index] : undefined;
    if (!id || id.startsWith("pending:") || id.startsWith("submission:")) return undefined;
    return id;
  };
  const permalinkFor = (entryId?: string) =>
    entryId && typeof window !== "undefined"
      ? `${window.location.origin}${location.pathname}?entry=${encodeURIComponent(entryId)}`
      : undefined;

  // Stable per-message keys: identity, role, and timestamp, with an occurrence
  // counted from the end so prepending an older page leaves every existing key
  // unchanged. Index-based keys remounted the whole transcript on "load older".
  const messageKeys = useMemo(() => {
    const list =
      streamingMessage && streamingMessage.role !== "toolResult"
        ? [...messages, streamingMessage]
        : messages;
    const seen = new Map<string, number>();
    const keys = new Map<AgentMessage, string>();
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const message = list[index]!;
      const base = `${message.role}:${message.timestamp ?? "none"}`;
      const occurrence = seen.get(base) ?? 0;
      seen.set(base, occurrence + 1);
      keys.set(message, `${base}:${occurrence}`);
    }
    return keys;
  }, [messages, streamingMessage]);

  const messageKey = (message: AgentMessage, index: number) =>
    messageKeys.get(message) ?? `${message.role}:${message.timestamp ?? index}`;

  const renderMessage = (
    message: AgentMessage,
    index: number,
    presentation: MessagePresentation = {},
  ) => {
    if (message.role === "artifact" || message.role === "toolResult") return null;
    const streaming = isStreaming && message === streamingMessage;
    const entryId = streaming ? undefined : entryIdAt(index);
    return (
      <MessageItem
        key={messageKey(message, index)}
        message={message}
        entryId={entryId}
        permalink={permalinkFor(entryId)}
        highlighted={Boolean(entryId && entryId === highlightedEntryId)}
        toolResultsById={toolResultsById}
        pendingToolCalls={pendingToolCalls}
        nestedTools={nestedTools}
        streaming={streaming}
        hidePendingToolCalls={!streaming && isStreaming}
        hideAnswer={presentation.hideAnswer}
        hideRunEnding={presentation.hideRunEnding}
        renderCompletedSecret={renderCompletedSecret}
        onEditMessage={onEditMessage}
        onRetryMessage={onRetryMessage}
        onForkMessage={onForkMessage}
      />
    );
  };

  const segments: MessageSegment[] = collapseRunDetails
    ? segmentByRun(renderMessages)
    : renderMessages.map((message, index) => ({ kind: "message", message, index }));
  const activity = new Map<number, CollaborationSummary[]>();
  for (const row of collaborations.data ?? []) {
    if (row.sourceSessionId !== sessionId && row.targetSessionId !== sessionId) continue;
    const originIndex = collaborationOriginIndex(renderMessages, row.id);
    if (originIndex < 0) continue;
    const anchor = segments.findIndex((segment) =>
      segment.kind === "message"
        ? segment.index === originIndex
        : segment.messages.some((entry) => entry.index === originIndex),
    );
    if (anchor < 0) continue;
    activity.set(anchor, [...(activity.get(anchor) ?? []), row]);
  }
  const renderActivity = (index: number) =>
    agentId && activity.has(index) ? (
      <CollaborationActivity
        agentId={agentId}
        items={activity.get(index)!}
        onRefresh={collaborations.refresh}
      />
    ) : null;
  return (
    <div className="flex min-w-0 flex-col gap-5">
      {segments.map((segment, segmentIndex) =>
        segment.kind === "message" ? (
          <Fragment key={`message:${messageKey(segment.message, segment.index)}`}>
            {renderMessage(segment.message, segment.index)}
            {renderActivity(segmentIndex)}
          </Fragment>
        ) : (
          <Fragment
            key={`run:${messageKey(segment.messages[0]!.message, segment.messages[0]!.index)}`}
          >
            {renderActivity(segmentIndex)}
            <CollapsedRun
              messages={segment.messages}
              entryIdAt={entryIdAt}
              permalinkFor={permalinkFor}
              highlightedEntryId={highlightedEntryId}
              active={isStreaming && segmentIndex === segments.length - 1}
              renderMessage={renderMessage}
              onEditMessage={onEditMessage}
              onForkMessage={onForkMessage}
            />
          </Fragment>
        ),
      )}
    </div>
  );
});

function segmentByRun(messages: AgentMessage[]): MessageSegment[] {
  const segments: MessageSegment[] = [];
  messages.forEach((message, index) => {
    if (message.role === "user" || message.role === "homeNotice") {
      segments.push({ kind: "message", message, index });
      return;
    }
    const last = segments.at(-1);
    if (last?.kind === "run") last.messages.push({ message, index });
    else segments.push({ kind: "run", messages: [{ message, index }] });
  });
  return segments;
}

/**
 * One run, folded down to the answer it ended on. The row above the answer
 * says how much work is folded away and opens it above the answer. The answer
 * stays outside the work details. A run with nothing to fold renders as it is.
 */
function CollapsedRun({
  messages,
  entryIdAt,
  permalinkFor,
  highlightedEntryId,
  active,
  renderMessage,
  onEditMessage,
  onForkMessage,
}: {
  messages: Array<{ message: AgentMessage; index: number }>;
  entryIdAt: (index: number) => string | undefined;
  permalinkFor: (entryId?: string) => string | undefined;
  highlightedEntryId?: string;
  /** The agent is still working on this run. */
  active: boolean;
  renderMessage: (
    message: AgentMessage,
    index: number,
    presentation?: MessagePresentation,
  ) => ReactNode;
  onEditMessage?: (message: AgentMessage) => void;
  onForkMessage?: (message: AgentMessage) => void;
}) {
  const { i18n } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const workId = useId();
  const assistants = messages.filter(
    (entry): entry is { message: AssistantMessageType; index: number } =>
      entry.message.role === "assistant",
  );
  const answer = [...assistants]
    .reverse()
    .find(
      (entry) =>
        hasText(entry.message) ||
        entry.message.content.some((part) => (part as { type: string }).type === "image"),
    );
  const answerEntryId = answer ? entryIdAt(answer.index) : undefined;
  const highlightedInsideWork = Boolean(
    highlightedEntryId &&
    messages.some((entry) => {
      if (entry === answer) return false;
      return entryIdAt(entry.index) === highlightedEntryId;
    }),
  );
  useEffect(() => {
    if (highlightedInsideWork) setExpanded(true);
  }, [highlightedInsideWork]);
  const last = assistants.at(-1);
  const toolCalls = assistants.reduce(
    (count, entry) =>
      count + entry.message.content.filter((part) => part.type === "toolCall").length,
    0,
  );
  const thought = assistants.some((entry) =>
    entry.message.content.some((part) => part.type === "thinking" && part.thinking.trim()),
  );
  const remarks = assistants.filter((entry) => entry !== answer && hasText(entry.message)).length;
  const folded = toolCalls > 0 || thought || remarks > 0;

  if (!folded && !active)
    return <>{messages.map((entry) => renderMessage(entry.message, entry.index))}</>;

  const summary = [
    toolCalls > 0
      ? i18n._("{count, plural, one {# tool call} other {# tool calls}}", { count: toolCalls })
      : "",
    thought ? i18n._("thinking") : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const failedTools = messages.filter(
    (entry) => entry.message.role === "toolResult" && entry.message.isError,
  ).length;
  const currentTool = active ? runningToolName(last?.message) : undefined;

  return (
    <div data-scroll-anchor className="flex min-w-0 flex-col gap-3">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={workId}
        className="mx-1 flex min-h-8 w-fit max-w-[calc(100%-0.5rem)] items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => setExpanded((value) => !value)}
      >
        {active ? (
          <Loader2Icon className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none text-primary" />
        ) : (
          <ChevronRightIcon
            className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")}
          />
        )}
        <span className="truncate">
          {active
            ? currentTool
              ? i18n._("Working · {currentTool}", { currentTool: currentTool })
              : i18n._("Working")
            : expanded
              ? i18n._("Hide work")
              : i18n._("Show work")}
          {summary ? ` · ${summary}` : ""}
        </span>
        {failedTools > 0 ? (
          <span className="shrink-0 text-destructive">
            <Trans>{failedTools} failed</Trans>
          </span>
        ) : null}
      </button>
      {expanded ? (
        <div id={workId} className="mx-3 flex min-w-0 flex-col gap-2 border-l border-border pl-3">
          {messages.map((entry) =>
            renderMessage(entry.message, entry.index, {
              hideAnswer: entry === answer,
              hideRunEnding: entry === last,
            }),
          )}
        </div>
      ) : null}
      {answer ? (
        <AnswerOnly
          message={answer.message}
          entryId={answerEntryId}
          permalink={permalinkFor(answerEntryId)}
          highlighted={Boolean(answerEntryId && answerEntryId === highlightedEntryId)}
          onEditMessage={active ? undefined : onEditMessage}
          onForkMessage={onForkMessage}
        />
      ) : null}
      {last ? <RunEnding message={last.message} /> : null}
    </div>
  );
}

function hasText(message: AssistantMessageType) {
  return message.content.some((part) => part.type === "text" && part.text.trim());
}

function runningToolName(message?: AssistantMessageType) {
  return message?.content.filter((part): part is ToolCall => part.type === "toolCall").at(-1)?.name;
}

/** An assistant message's prose, with its working and its usage line left out. */
function AnswerOnly({
  message,
  entryId,
  permalink,
  highlighted,
  onEditMessage,
  onForkMessage,
}: {
  message: AssistantMessageType;
  entryId?: string;
  permalink?: string;
  highlighted?: boolean;
  onEditMessage?: (message: AgentMessage) => void;
  onForkMessage?: (message: AgentMessage) => void;
}) {
  const { i18n } = useLingui();
  const text = message.content
    .filter((part) => part.type === "text" && part.text.trim())
    .map((part) => (part as { text: string }).text)
    .join("\n\n");
  return (
    <div
      data-scroll-anchor
      data-entry-id={entryId}
      className={cn(
        "group flex min-w-0 flex-col gap-2 rounded-lg px-3 text-sm transition-colors",
        highlighted && "bg-primary/10 py-2 ring-1 ring-primary/40",
      )}
    >
      <MarkdownContent content={text} />
      {(message.content as DisplayAssistantContentPart[]).map((part, index) =>
        part.type === "image" ? (
          <ImagePreview
            key={index}
            data={part.data}
            url={part.url}
            mimeType={part.mimeType}
            label={i18n._("Image")}
          />
        ) : null,
      )}
      <div className="mt-1">
        <MessageActions
          message={message}
          permalink={permalink}
          onEdit={onEditMessage}
          onFork={onForkMessage}
        />
      </div>
    </div>
  );
}

/** How a run ended, when that was not an answer: an error or a stop. */
function RunEnding({ message }: { message: AssistantMessageType }) {
  if (message.stopReason === "error" && message.errorMessage) {
    return (
      <div className="mx-4 flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
        <AlertCircleIcon />
        <span>{message.errorMessage}</span>
      </div>
    );
  }
  if (message.stopReason === "aborted")
    return (
      <div className="px-4 text-sm italic text-destructive">
        <Trans>Interrupted</Trans>
      </div>
    );
  return null;
}

const MessageItem = memo(function MessageItem({
  message,
  entryId,
  permalink,
  highlighted,
  toolResultsById,
  pendingToolCalls,
  nestedTools,
  streaming,
  hidePendingToolCalls,
  hideAnswer,
  hideRunEnding,
  renderCompletedSecret,
  onEditMessage,
  onRetryMessage,
  onForkMessage,
}: {
  message: AgentMessage;
  entryId?: string;
  permalink?: string;
  highlighted?: boolean;
  toolResultsById: Map<string, ToolResultMessage>;
  pendingToolCalls: ReadonlySet<string>;
  nestedTools?: readonly NestedToolSlot[];
  streaming: boolean;
  hidePendingToolCalls: boolean;
  hideAnswer?: boolean;
  hideRunEnding?: boolean;
  renderCompletedSecret?: (requestId: string) => ReactNode;
  onEditMessage?: (message: AgentMessage) => void;
  onRetryMessage?: (message: AgentMessage) => void;
  onForkMessage?: (message: AgentMessage) => void;
}) {
  const { i18n } = useLingui();
  if (message.role === "homeNotice") {
    const reply = collaborationReply(message);
    if (reply)
      return (
        <div data-scroll-anchor data-entry-id={entryId}>
          <CollaborationReplyCard reply={reply} />
        </div>
      );
    const issue = homeIssueUpdate(message);
    if (issue)
      return (
        <div data-scroll-anchor data-entry-id={entryId}>
          <HomeTaskCard issue={issue} />
        </div>
      );
    if (message.text === "New context")
      return (
        <div
          data-scroll-anchor
          data-entry-id={entryId}
          role="separator"
          aria-label={i18n._("New context")}
          className="flex min-w-0 items-center gap-3 py-2 text-xs text-muted-foreground"
        >
          <Separator className="min-w-0 flex-1" />
          <span className="shrink-0">
            <Trans>New context</Trans>
          </span>
          <Separator className="min-w-0 flex-1" />
        </div>
      );
    const legacySubtask = message.text.match(
      /\[Open helper\]\((\/agents\/[^\s)]+\/helpers\/\d+)\)/,
    );
    if (legacySubtask)
      return (
        <div data-scroll-anchor data-entry-id={entryId}>
          <SubtaskResultLink href={legacySubtask[1]!} />
        </div>
      );
    return (
      <div
        data-scroll-anchor
        data-entry-id={entryId}
        role="status"
        className={cn(
          "rounded-lg py-3 text-sm text-muted-foreground transition-colors",
          highlighted && "bg-primary/10 px-3 ring-1 ring-primary/40",
        )}
      >
        <MarkdownContent content={message.text} />
      </div>
    );
  }
  if (message.role === "assistant") {
    return (
      <div
        data-scroll-anchor
        data-entry-id={hideAnswer ? undefined : entryId}
        className={cn(
          "group flex min-w-0 flex-col gap-1 rounded-lg transition-colors",
          !hideAnswer && highlighted && "bg-primary/10 py-2 ring-1 ring-primary/40",
        )}
      >
        <AssistantMessage
          messageForActions={message}
          permalink={permalink}
          message={message as AssistantMessageType}
          toolResultsById={toolResultsById}
          pendingToolCalls={pendingToolCalls}
          nestedTools={nestedTools}
          streaming={streaming}
          hidePendingToolCalls={hidePendingToolCalls}
          hideAnswer={hideAnswer}
          hideRunEnding={hideRunEnding}
          renderCompletedSecret={renderCompletedSecret}
          onEditMessage={onEditMessage}
          onForkMessage={onForkMessage}
        />
      </div>
    );
  }

  if (message.role === "user") {
    const receipt = getUserRequestReceipt(message);
    if (receipt)
      return (
        <div data-scroll-anchor data-entry-id={entryId}>
          <UserRequestReceiptView receipt={receipt} renderCompletedSecret={renderCompletedSecret} />
        </div>
      );
    return (
      <div
        data-scroll-anchor
        data-entry-id={entryId}
        className={cn(
          "group flex min-w-0 flex-col gap-1 rounded-lg transition-colors",
          highlighted && "bg-primary/10 py-2 ring-1 ring-primary/40",
        )}
      >
        <UserMessage message={message} />
        <div className="flex justify-end px-3">
          <MessageActions
            message={message}
            permalink={permalink}
            onEdit={onEditMessage}
            onRetry={onRetryMessage}
            onFork={onForkMessage}
          />
        </div>
      </div>
    );
  }

  return null;
});

/** How a question or credential request ended, shown where the agent received the response. */
function UserRequestReceiptView({
  receipt,
  renderCompletedSecret,
}: {
  receipt: UserRequestReceipt;
  renderCompletedSecret?: (requestId: string) => ReactNode;
}) {
  const { i18n } = useLingui();
  const completedSecret =
    receipt.kind === "secret" ? renderCompletedSecret?.(receipt.requestId) : null;
  if (completedSecret) return <div className="px-3">{completedSecret}</div>;
  const answered = receipt.status === "answered";
  return (
    <div className="px-3" data-testid="user-request-receipt">
      <Alert>
        {receipt.kind === "secret" ? <KeyRoundIcon /> : <MessageSquareTextIcon />}
        <AlertTitle className="flex flex-wrap items-center gap-2">
          {receipt.kind === "secret" ? (
            <code>{receipt.name}</code>
          ) : answered ? (
            i18n._("Answer sent")
          ) : (
            i18n._("Question response")
          )}
          <Badge variant="secondary">
            {answered
              ? receipt.kind === "secret"
                ? i18n._("Credential provided")
                : i18n._("Answered")
              : receipt.status === "cancelled"
                ? i18n._("Declined")
                : receipt.status === "expired"
                  ? i18n._("Expired")
                  : i18n._("Unavailable")}
          </Badge>
        </AlertTitle>
        <AlertDescription>
          {receipt.kind === "secret" ? (
            answered ? (
              receipt.scope === "agent" ? (
                i18n._("Saved for reuse across sessions in this environment.")
              ) : (
                i18n._("Provided for this session only.")
              )
            ) : (
              i18n._("This request did not make a credential available to the agent.")
            )
          ) : (
            <>
              <span>{receipt.question}</span>
              {answered ? <span className="whitespace-pre-wrap">{receipt.answer}</span> : null}
            </>
          )}
        </AlertDescription>
      </Alert>
    </div>
  );
}

function UserMessage({ message }: { message: AgentMessage }) {
  const { i18n } = useLingui();
  const text = getMessageText(message);
  const skill = parseSkillInvocation(text);
  const images = getMessageImages(message);

  return (
    <div className="flex min-w-0 justify-end px-3">
      <div className="min-w-0 max-w-[92%] rounded-2xl rounded-tr-md border border-border/50 bg-secondary px-3 py-2 text-sm sm:max-w-[85%]">
        {skill ? (
          <details>
            <summary className="cursor-pointer text-sm font-medium">
              <Trans>Using skill: {skill.name}</Trans>
            </summary>
            <div className="mt-2 border-l pl-3 text-xs text-muted-foreground">
              <div className="truncate">{skill.location}</div>
              <MarkdownContent content={skill.body} />
            </div>
            {skill.prompt ? (
              <div className="mt-3">
                <MarkdownContent content={skill.prompt} />
              </div>
            ) : null}
          </details>
        ) : text ? (
          <MarkdownContent content={text} />
        ) : null}
        <MessageReferences message={message} />
        {images.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {images.map((image, index) => (
              <ImagePreview
                key={`${image.mimeType}:${image.url ?? index}`}
                data={image.data}
                url={image.url}
                mimeType={image.mimeType}
                label={i18n._("Image")}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function AssistantMessage({
  messageForActions,
  permalink,
  message,
  toolResultsById,
  pendingToolCalls,
  nestedTools,
  streaming,
  hidePendingToolCalls,
  hideAnswer = false,
  hideRunEnding = false,
  renderCompletedSecret,
  onEditMessage,
  onForkMessage,
}: {
  messageForActions: AgentMessage;
  permalink?: string;
  message: AssistantMessageType;
  toolResultsById: Map<string, ToolResultMessage>;
  pendingToolCalls: ReadonlySet<string>;
  nestedTools?: readonly NestedToolSlot[];
  streaming: boolean;
  hidePendingToolCalls: boolean;
  hideAnswer?: boolean;
  hideRunEnding?: boolean;
  renderCompletedSecret?: (requestId: string) => ReactNode;
  onEditMessage?: (message: AgentMessage) => void;
  onForkMessage?: (message: AgentMessage) => void;
}) {
  const { i18n } = useLingui();
  const usageText = !streaming ? formatUsage(message.usage) : "";
  const assistantContent = (message.content as DisplayAssistantContentPart[]).filter(
    (part) =>
      part.type !== "toolCall" && (!hideAnswer || (part.type !== "text" && part.type !== "image")),
  );
  const toolCalls = message.content.filter((part) => part.type === "toolCall");
  const lastTextIndex = assistantContent.reduce(
    (lastIndex, part, index) => (part.type === "text" && part.text.trim() ? index : lastIndex),
    -1,
  );

  return (
    <div className="flex min-w-0 flex-col gap-3 px-3 text-sm">
      {assistantContent.map((part, index) => {
        if (part.type === "text" && part.text.trim()) {
          return (
            <div key={index} className="flex min-w-0 flex-col gap-1">
              <MarkdownContent content={part.text} />
              {index === lastTextIndex ? (
                <div className="mt-1">
                  <MessageActions
                    message={messageForActions}
                    permalink={permalink}
                    onEdit={streaming ? undefined : onEditMessage}
                    onFork={onForkMessage}
                  />
                </div>
              ) : null}
            </div>
          );
        }
        if (part.type === "thinking" && part.thinking.trim()) {
          return <ThinkingDetails key={index} thinking={part.thinking} streaming={streaming} />;
        }
        if (part.type === "image") {
          const image = part as typeof part & { data?: string; url?: string };
          return (
            <div key={index}>
              <ImagePreview
                data={image.data}
                url={image.url}
                mimeType={image.mimeType}
                label={i18n._("Image")}
              />
            </div>
          );
        }
        return null;
      })}
      {toolCalls.map((part) => {
        const toolCall = part as ToolCall;
        const pending = pendingToolCalls.has(toolCall.id);
        const result = toolResultsById.get(toolCall.id);
        if (hidePendingToolCalls && pending && !result) return null;
        const receipt = result && getUserRequestReceipt(result);
        if (receipt)
          return (
            <UserRequestReceiptView
              key={toolCall.id}
              receipt={receipt}
              renderCompletedSecret={renderCompletedSecret}
            />
          );
        // The request card at the composer stands for a call waiting on the user.
        if (!result && userRequestTools.has(toolCall.name)) return null;
        return (
          <ToolCallView
            key={toolCall.id}
            toolCall={toolCall}
            result={result}
            nestedTools={nestedTools?.filter((slot) => slot.parentCallId === toolCall.id)}
            pending={pending}
            streaming={streaming}
            aborted={message.stopReason === "aborted" && !result}
          />
        );
      })}
      {usageText ? (
        <div className="text-[11px] text-muted-foreground/80 tabular-nums">{usageText}</div>
      ) : null}
      {!hideRunEnding && message.stopReason === "error" && message.errorMessage ? (
        <div className="flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
          <AlertCircleIcon />
          <span>{message.errorMessage}</span>
        </div>
      ) : null}
      {!hideRunEnding && message.stopReason === "aborted" ? (
        <div className="text-sm italic text-destructive">
          <Trans>Request aborted</Trans>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Open while a reply is streaming, and stay closed once the reader collapses it.
 * `open={streaming}` on every delta snaps it back open, so stop never sticks.
 */
function ThinkingDetails({ thinking, streaming }: { thinking: string; streaming: boolean }) {
  const [dismissed, setDismissed] = useState(false);
  return (
    <details
      className="thinking-details min-w-0 rounded-lg bg-muted/50 px-3 py-2 text-muted-foreground"
      open={streaming && !dismissed}
      onToggle={(event) => {
        if (!streaming) return;
        const nextDismissed = !event.currentTarget.open;
        setDismissed((current) => (current === nextDismissed ? current : nextDismissed));
      }}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium">
        <BrainIcon className="size-3.5" />
        <Trans>Thinking</Trans>
        <ChevronRightIcon className="thinking-chevron ml-auto size-3.5" />
      </summary>
      <div className="mt-2">
        <MarkdownContent content={thinking} thinking />
      </div>
    </details>
  );
}

function ImagePreview({
  data,
  url,
  mimeType,
  label,
}: {
  data?: string;
  url?: string;
  mimeType: string;
  label: string;
}) {
  const src = imageSrc({ url, data, mimeType });
  if (!src) return null;

  return <ZoomableImage src={src} alt={label} caption={label} />;
}

function SubtaskResultLink({ href }: { href: string }) {
  const location = useLocation();
  return (
    <Button asChild variant="outline">
      <Link to={subtaskLinkTarget(href, location) ?? href} replace preventScrollReset>
        <Trans>View subtask result</Trans>
      </Link>
    </Button>
  );
}
