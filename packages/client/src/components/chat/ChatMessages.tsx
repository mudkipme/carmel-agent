import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type {
  AgentMessage,
  AssistantMessage as AssistantMsg,
  ToolCall,
  ToolResultMessage,
} from "@carmel-agent/shared/pi";
import {
  collaborationReply,
  getMessageReferences,
  getUserRequestReceipt,
  homeIssueUpdate,
  isEditableAssistantMessage,
  isUserMessage,
  parseSkillInvocation,
  referenceKey,
  referenceLabel,
  resolveCarmelLinks,
  type CollaborationSummary,
  type NestedToolSlot,
  type UserRequestReceipt,
} from "@carmel-agent/shared";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  AtSignIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CopyIcon,
  GitForkIcon,
  KeyRoundIcon,
  LinkIcon,
  Loader2Icon,
  MessageSquareTextIcon,
  PencilIcon,
  RotateCcwIcon,
} from "lucide-react";
import {
  createContext,
  Fragment,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { AgentAvatar } from "@/components/harness/shell/AgentAvatar";
import { describeIssue } from "@/components/harness/tasks/issue-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useCopy } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { showError } from "@/lib/errors";
import { agentFilesPath } from "@/lib/file-links";
import { subtaskLinkTarget } from "@/lib/subtask-navigation";
import { cn } from "@/lib/utils";
import { workspaceChatPath } from "@/lib/workspace-layout";
import { useHarnessStore } from "@/store/harness-store";
import { GenerativeUiContext } from "./generative-ui-context";
import { MarkdownContent } from "./MarkdownContent";
import { ImagePreview, ImagePreviewList, ToolCallView } from "./ToolCallView";
import { IconBtn } from "./ui-kit";
import {
  buildToolResultsById,
  collaborationOriginIndex,
  formatUsage,
  getMessageImages,
  getMessageText,
} from "./chat-utils";
import { WorkspaceFileLinkAgentContext } from "./workspace-file-links";

const userRequestTools = new Set(["ask_user_question", "request_secret"]);
const highlightClass = "bg-primary/10 py-2 ring-1 ring-primary/40";
const collabStatuses = {
  queued: /*i18n*/ "Queued",
  working: /*i18n*/ "Working",
  answered: /*i18n*/ "Answered",
  failed: /*i18n*/ "Failed",
  cancelled: /*i18n*/ "Cancelled",
};

type MsgEntry = { message: AgentMessage; index: number };
type Segment =
  | { kind: "message"; message: AgentMessage; index: number }
  | { kind: "run"; messages: MsgEntry[] };
type DisplayPart =
  | AssistantMsg["content"][number]
  | { type: "image"; data?: string; url?: string; mimeType: string };
type Presentation = { hideAnswer?: boolean; hideRunEnding?: boolean };
type MsgCtxValue = {
  toolResultsById: Map<string, ToolResultMessage>;
  pendingToolCalls: ReadonlySet<string>;
  nestedTools?: readonly NestedToolSlot[];
  renderCompletedSecret?: (requestId: string) => ReactNode;
  onEditMessage?: (message: AgentMessage) => void;
  onRetryMessage?: (message: AgentMessage) => void;
  onForkMessage?: (message: AgentMessage) => void;
  generativeUi: boolean;
  onSuggestMessage?: (text: string) => void;
};

const MsgCtx = createContext<MsgCtxValue>(null!);
const hasText = (m: AssistantMsg) => m.content.some((p) => p.type === "text" && p.text.trim());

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
  onSuggestMessage,
}: {
  agentId?: string;
  sessionId?: string;
  messages: AgentMessage[];
  messageEntryIds?: readonly string[];
  highlightedEntryId?: string;
  streamingMessage?: AgentMessage;
  pendingToolCalls: ReadonlySet<string>;
  nestedTools?: readonly NestedToolSlot[];
  isStreaming: boolean;
  collapseRunDetails?: boolean;
  renderCompletedSecret?: (requestId: string) => ReactNode;
  onEditMessage?: (message: AgentMessage) => void;
  onRetryMessage?: (message: AgentMessage) => void;
  onForkMessage?: (message: AgentMessage) => void;
  onSuggestMessage?: (text: string) => void;
}) {
  const location = useLocation();
  const generativeUi = useHarnessStore((s) =>
    Boolean(s.agents.find((a) => a.id === agentId)?.generativeUiEnabled),
  );
  const collaborations = useRemoteResource({
    key: `collaborations:${agentId}:${sessionId}`,
    enabled: Boolean(agentId && sessionId),
    load: (signal) => api.getCollaborations(agentId!, signal),
    topics: ["sessions", "issues"],
  });
  const toolResultsById = useMemo(() => buildToolResultsById(messages), [messages]);
  const renderMessages = useMemo(
    () =>
      streamingMessage && streamingMessage.role !== "toolResult"
        ? [...messages, streamingMessage]
        : messages,
    [messages, streamingMessage],
  );
  const ctx = useMemo(
    () => ({
      toolResultsById,
      pendingToolCalls,
      nestedTools,
      renderCompletedSecret,
      onEditMessage,
      onRetryMessage,
      onForkMessage,
      generativeUi,
      onSuggestMessage,
    }),
    [
      toolResultsById,
      pendingToolCalls,
      nestedTools,
      renderCompletedSecret,
      onEditMessage,
      onRetryMessage,
      onForkMessage,
      generativeUi,
      onSuggestMessage,
    ],
  );

  const entryIdAt = (index: number) => {
    const id = index < messages.length ? messageEntryIds?.[index] : undefined;
    return !id || id.startsWith("pending:") || id.startsWith("submission:") ? undefined : id;
  };
  const permalinkFor = (entryId?: string) =>
    entryId && typeof window !== "undefined"
      ? `${window.location.origin}${location.pathname}?entry=${encodeURIComponent(entryId)}`
      : undefined;

  const messageKeys = useMemo(() => {
    const seen = new Map<string, number>();
    const keys = new Map<AgentMessage, string>();
    for (let i = renderMessages.length - 1; i >= 0; i -= 1) {
      const m = renderMessages[i]!;
      const base = `${m.role}:${m.timestamp ?? "none"}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      keys.set(m, `${base}:${n}`);
    }
    return keys;
  }, [renderMessages]);
  const keyOf = (m: AgentMessage, i: number) =>
    messageKeys.get(m) ?? `${m.role}:${m.timestamp ?? i}`;

  const renderMessage = (message: AgentMessage, index: number, p: Presentation = {}) => {
    if (message.role === "artifact" || message.role === "toolResult") return null;
    const streaming = isStreaming && message === streamingMessage;
    const entryId = streaming ? undefined : entryIdAt(index);
    return (
      <MessageItem
        key={keyOf(message, index)}
        message={message}
        entryId={entryId}
        permalink={permalinkFor(entryId)}
        highlighted={Boolean(entryId && entryId === highlightedEntryId)}
        streaming={streaming}
        hidePendingToolCalls={!streaming && isStreaming}
        hideAnswer={p.hideAnswer}
        hideRunEnding={p.hideRunEnding}
      />
    );
  };

  const segments: Segment[] = collapseRunDetails
    ? renderMessages.reduce<Segment[]>((acc, message, index) => {
        if (message.role === "user" || message.role === "homeNotice") {
          acc.push({ kind: "message", message, index });
        } else {
          const last = acc.at(-1);
          if (last?.kind === "run") last.messages.push({ message, index });
          else acc.push({ kind: "run", messages: [{ message, index }] });
        }
        return acc;
      }, [])
    : renderMessages.map((message, index) => ({ kind: "message", message, index }));

  const activity = new Map<number, CollaborationSummary[]>();
  for (const row of collaborations.data ?? []) {
    if (row.sourceSessionId !== sessionId && row.targetSessionId !== sessionId) continue;
    const origin = collaborationOriginIndex(renderMessages, row.id);
    if (origin < 0) continue;
    const anchor = segments.findIndex((s) =>
      s.kind === "message" ? s.index === origin : s.messages.some((e) => e.index === origin),
    );
    if (anchor >= 0) activity.set(anchor, [...(activity.get(anchor) ?? []), row]);
  }
  const renderActivity = (i: number) =>
    agentId && activity.has(i) ? (
      <CollaborationActivity
        agentId={agentId}
        items={activity.get(i)!}
        onRefresh={collaborations.refresh}
      />
    ) : null;

  return (
    <MsgCtx value={ctx}>
      <div className="flex min-w-0 flex-col gap-5">
        {segments.map((seg, segIdx) =>
          seg.kind === "message" ? (
            <Fragment key={`message:${keyOf(seg.message, seg.index)}`}>
              {renderMessage(seg.message, seg.index)}
              {renderActivity(segIdx)}
            </Fragment>
          ) : (
            <Fragment key={`run:${keyOf(seg.messages[0]!.message, seg.messages[0]!.index)}`}>
              {renderActivity(segIdx)}
              <CollapsedRun
                messages={seg.messages}
                entryIdAt={entryIdAt}
                permalinkFor={permalinkFor}
                highlightedEntryId={highlightedEntryId}
                active={isStreaming && segIdx === segments.length - 1}
                renderMessage={renderMessage}
              />
            </Fragment>
          ),
        )}
      </div>
    </MsgCtx>
  );
});

function EntryWrap({
  entryId,
  highlighted,
  children,
}: {
  entryId?: string;
  highlighted?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-scroll-anchor
      data-entry-id={entryId}
      className={cn(
        "group flex min-w-0 flex-col gap-1 rounded-lg transition-colors",
        highlighted && highlightClass,
      )}
    >
      {children}
    </div>
  );
}

function CollapsedRun({
  messages,
  entryIdAt,
  permalinkFor,
  highlightedEntryId,
  active,
  renderMessage,
}: {
  messages: MsgEntry[];
  entryIdAt: (i: number) => string | undefined;
  permalinkFor: (id?: string) => string | undefined;
  highlightedEntryId?: string;
  active: boolean;
  renderMessage: (m: AgentMessage, i: number, p?: Presentation) => ReactNode;
}) {
  const { i18n } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const workId = useId();
  const assistants = messages.filter(
    (e): e is { message: AssistantMsg; index: number } => e.message.role === "assistant",
  );
  const answer = [...assistants]
    .reverse()
    .find(
      (e) =>
        hasText(e.message) ||
        e.message.content.some((p) => (p as { type: string }).type === "image"),
    );
  const answerEntryId = answer ? entryIdAt(answer.index) : undefined;
  const hitWork = Boolean(
    highlightedEntryId &&
    messages.some((e) => e !== answer && entryIdAt(e.index) === highlightedEntryId),
  );
  useEffect(() => {
    if (hitWork) setExpanded(true);
  }, [hitWork]);
  const last = assistants.at(-1);
  const toolCalls = assistants.reduce(
    (n, e) => n + e.message.content.filter((p) => p.type === "toolCall").length,
    0,
  );
  const thought = assistants.some((e) =>
    e.message.content.some((p) => p.type === "thinking" && p.thinking.trim()),
  );
  const remarks = assistants.filter((e) => e !== answer && hasText(e.message)).length;
  if (!(toolCalls > 0 || thought || remarks > 0) && !active) {
    return <>{messages.map((e) => renderMessage(e.message, e.index))}</>;
  }

  const summary = [
    toolCalls > 0
      ? i18n._("{count, plural, one {# tool call} other {# tool calls}}", { count: toolCalls })
      : "",
    thought ? i18n._("thinking") : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const failedTools = messages.filter(
    (e) => e.message.role === "toolResult" && e.message.isError,
  ).length;
  const currentTool = active
    ? last?.message.content.filter((p): p is ToolCall => p.type === "toolCall").at(-1)?.name
    : undefined;

  return (
    <div data-scroll-anchor className="flex min-w-0 flex-col gap-3">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={workId}
        className="mx-1 flex min-h-8 w-fit max-w-[calc(100%-0.5rem)] items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => setExpanded((v) => !v)}
      >
        {active ? (
          <Loader2Icon className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
        ) : (
          <ChevronRightIcon
            className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")}
          />
        )}
        <span className="truncate">
          {active
            ? currentTool
              ? i18n._("Working · {currentTool}", { currentTool })
              : i18n._("Working")
            : expanded
              ? i18n._("Hide work")
              : i18n._("Show work")}
          {summary ? ` · ${summary}` : ""}
        </span>
        {failedTools > 0 && (
          <span className="shrink-0 text-destructive">
            <Trans>{failedTools} failed</Trans>
          </span>
        )}
      </button>
      {expanded && (
        <div id={workId} className="mx-3 flex min-w-0 flex-col gap-2 border-l border-border pl-3">
          {messages.map((e) =>
            renderMessage(e.message, e.index, {
              hideAnswer: e === answer,
              hideRunEnding: e === last,
            }),
          )}
        </div>
      )}
      {answer && (
        <EntryWrap
          entryId={answerEntryId}
          highlighted={Boolean(answerEntryId && answerEntryId === highlightedEntryId)}
        >
          <AssistantMessage
            message={answer.message}
            permalink={permalinkFor(answerEntryId)}
            answerOnly
            streaming={active}
          />
        </EntryWrap>
      )}
      {last && <RunEnding message={last.message} abortedLabel={<Trans>Interrupted</Trans>} inset />}
    </div>
  );
}

function RunEnding({
  message,
  abortedLabel,
  inset,
}: {
  message: AssistantMsg;
  abortedLabel: ReactNode;
  inset?: boolean;
}) {
  if (message.stopReason === "error" && message.errorMessage) {
    return (
      <div
        className={cn(
          "flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive",
          inset && "mx-4",
        )}
      >
        <AlertCircleIcon />
        <span>{message.errorMessage}</span>
      </div>
    );
  }
  return message.stopReason === "aborted" ? (
    <div className={cn("text-sm italic text-destructive", inset && "px-4")}>{abortedLabel}</div>
  ) : null;
}

const MessageItem = memo(function MessageItem({
  message,
  entryId,
  permalink,
  highlighted,
  streaming,
  hidePendingToolCalls,
  hideAnswer,
  hideRunEnding,
}: {
  message: AgentMessage;
  entryId?: string;
  permalink?: string;
  highlighted?: boolean;
  streaming: boolean;
  hidePendingToolCalls: boolean;
  hideAnswer?: boolean;
  hideRunEnding?: boolean;
}) {
  const { i18n } = useLingui();
  const location = useLocation();
  const { onEditMessage, onRetryMessage, onForkMessage } = useContext(MsgCtx);

  if (message.role === "homeNotice") {
    const reply = collaborationReply(message);
    if (reply)
      return (
        <div data-scroll-anchor data-entry-id={entryId}>
          <CollaborationReplyCard reply={reply} />
        </div>
      );
    const issue = homeIssueUpdate(message);
    if (issue) {
      const state = describeIssue({ ...issue, running: false });
      return (
        <div data-scroll-anchor data-entry-id={entryId}>
          <Link
            to={`/agents/${issue.agentId}/tasks/${issue.id}?from=home`}
            aria-label={i18n._("Open task: {title}", { title: issue.title })}
            className="group block w-full max-w-md rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-home-issue={issue.id}
          >
            <Card className="gap-0 py-3">
              <CardHeader>
                <CardTitle className="min-w-0 break-words group-hover:underline">
                  {issue.title}
                </CardTitle>
                <CardDescription className="flex items-center gap-1.5">
                  <state.Icon aria-hidden className={cn("size-3.5", state.className)} />
                  {state.label}
                </CardDescription>
                <CardAction>
                  <ChevronRightIcon aria-hidden className="size-4 text-muted-foreground" />
                </CardAction>
              </CardHeader>
            </Card>
          </Link>
        </div>
      );
    }
    if (message.text === "New context") {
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
    }
    const legacy = message.text.match(/\[Open helper\]\((\/agents\/[^\s)]+\/helpers\/\d+)\)/);
    if (legacy) {
      return (
        <div data-scroll-anchor data-entry-id={entryId}>
          <Button asChild variant="outline">
            <Link
              to={subtaskLinkTarget(legacy[1]!, location) ?? legacy[1]!}
              replace
              preventScrollReset
            >
              <Trans>View subtask result</Trans>
            </Link>
          </Button>
        </div>
      );
    }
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
      <EntryWrap
        entryId={hideAnswer ? undefined : entryId}
        highlighted={!hideAnswer && highlighted}
      >
        <AssistantMessage
          message={message as AssistantMsg}
          permalink={permalink}
          streaming={streaming}
          hidePendingToolCalls={hidePendingToolCalls}
          hideAnswer={hideAnswer}
          hideRunEnding={hideRunEnding}
        />
      </EntryWrap>
    );
  }

  if (message.role === "user") {
    const receipt = getUserRequestReceipt(message);
    if (receipt)
      return (
        <div data-scroll-anchor data-entry-id={entryId}>
          <UserRequestReceiptView receipt={receipt} />
        </div>
      );
    const text = getMessageText(message);
    const skill = parseSkillInvocation(text);
    const images = getMessageImages(message);
    return (
      <EntryWrap entryId={entryId} highlighted={highlighted}>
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
                {skill.prompt && (
                  <div className="mt-3">
                    <MarkdownContent content={skill.prompt} />
                  </div>
                )}
              </details>
            ) : text ? (
              <MarkdownContent content={text} />
            ) : null}
            <MessageReferences message={message} />
            <ImagePreviewList
              images={images}
              alt={i18n._("Image")}
              caption={i18n._("Image")}
              className="mt-3"
            />
          </div>
        </div>
        <div className="flex justify-end px-3">
          <MessageActions
            message={message}
            permalink={permalink}
            onEdit={onEditMessage}
            onRetry={onRetryMessage}
            onFork={onForkMessage}
          />
        </div>
      </EntryWrap>
    );
  }
  return null;
});

function UserRequestReceiptView({ receipt }: { receipt: UserRequestReceipt }) {
  const { i18n } = useLingui();
  const { renderCompletedSecret } = useContext(MsgCtx);
  const completed = receipt.kind === "secret" ? renderCompletedSecret?.(receipt.requestId) : null;
  if (completed) return <div className="px-3">{completed}</div>;
  const answered = receipt.status === "answered";
  const statusBadge = answered
    ? receipt.kind === "secret"
      ? i18n._("Credential provided")
      : i18n._("Answered")
    : receipt.status === "cancelled"
      ? i18n._("Declined")
      : receipt.status === "expired"
        ? i18n._("Expired")
        : i18n._("Unavailable");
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
          <Badge variant="secondary">{statusBadge}</Badge>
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
              {answered && <span className="whitespace-pre-wrap">{receipt.answer}</span>}
            </>
          )}
        </AlertDescription>
      </Alert>
    </div>
  );
}

function AssistantMessage({
  message,
  permalink,
  streaming,
  hidePendingToolCalls,
  hideAnswer,
  hideRunEnding,
  answerOnly,
}: {
  message: AssistantMsg;
  permalink?: string;
  streaming: boolean;
  hidePendingToolCalls?: boolean;
  hideAnswer?: boolean;
  hideRunEnding?: boolean;
  answerOnly?: boolean;
}) {
  const { i18n } = useLingui();
  const {
    toolResultsById,
    pendingToolCalls,
    nestedTools,
    onEditMessage,
    onForkMessage,
    generativeUi,
    onSuggestMessage,
  } = useContext(MsgCtx);
  const view = useMemo(
    () => (generativeUi ? { streaming, onSuggestMessage } : null),
    [generativeUi, streaming, onSuggestMessage],
  );
  const usageText = !answerOnly && !streaming ? formatUsage(message.usage) : "";
  const content = (message.content as DisplayPart[]).filter((p) =>
    answerOnly
      ? p.type === "text" || p.type === "image"
      : p.type !== "toolCall" && (!hideAnswer || (p.type !== "text" && p.type !== "image")),
  );
  const toolCalls = answerOnly
    ? []
    : message.content.filter((p): p is ToolCall => p.type === "toolCall");
  const lastTextIndex = content.reduce(
    (last, p, i) => (p.type === "text" && p.text.trim() ? i : last),
    -1,
  );
  const actionsNode = (
    <div className="mt-1">
      <MessageActions
        message={message}
        permalink={permalink}
        onEdit={streaming ? undefined : onEditMessage}
        onFork={onForkMessage}
      />
    </div>
  );

  return (
    <div className={cn("flex min-w-0 flex-col px-3 text-sm", answerOnly ? "gap-2" : "gap-3")}>
      {content.map((part, i) => {
        if (part.type === "text" && part.text.trim()) {
          return (
            <div key={i} className="flex min-w-0 flex-col gap-1">
              <GenerativeUiContext value={view}>
                <MarkdownContent content={part.text} />
              </GenerativeUiContext>
              {i === lastTextIndex && actionsNode}
            </div>
          );
        }
        if (part.type === "thinking" && part.thinking.trim())
          return <ThinkingDetails key={i} thinking={part.thinking} streaming={streaming} />;
        if (part.type === "image")
          return (
            <div key={i}>
              <ImagePreview image={part} alt={i18n._("Image")} caption={i18n._("Image")} />
            </div>
          );
        return null;
      })}
      {answerOnly && lastTextIndex === -1 && actionsNode}
      {toolCalls.map((tc) => {
        const pending = pendingToolCalls.has(tc.id);
        const result = toolResultsById.get(tc.id);
        if (hidePendingToolCalls && pending && !result) return null;
        const receipt = result && getUserRequestReceipt(result);
        if (receipt) return <UserRequestReceiptView key={tc.id} receipt={receipt} />;
        if (!result && userRequestTools.has(tc.name)) return null;
        return (
          <ToolCallView
            key={tc.id}
            toolCall={tc}
            result={result}
            nestedTools={nestedTools?.filter((s) => s.parentCallId === tc.id)}
            pending={pending}
            streaming={streaming}
            aborted={message.stopReason === "aborted" && !result}
          />
        );
      })}
      {usageText && (
        <div className="text-[11px] text-muted-foreground/80 tabular-nums">{usageText}</div>
      )}
      {!answerOnly && !hideRunEnding && (
        <RunEnding message={message} abortedLabel={<Trans>Request aborted</Trans>} />
      )}
    </div>
  );
}

function ThinkingDetails({ thinking, streaming }: { thinking: string; streaming: boolean }) {
  const [dismissed, setDismissed] = useState(false);
  return (
    <details
      className="thinking-details min-w-0 rounded-lg bg-muted/50 px-3 py-2 text-muted-foreground"
      open={streaming && !dismissed}
      onToggle={(e) => {
        if (streaming) setDismissed(!e.currentTarget.open);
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

function MessageActions({
  message,
  permalink,
  onEdit,
  onRetry,
  onFork,
}: {
  message: AgentMessage;
  permalink?: string;
  onEdit?: (m: AgentMessage) => void;
  onRetry?: (m: AgentMessage) => void;
  onFork?: (m: AgentMessage) => void;
}) {
  const { i18n } = useLingui();
  const msgCopy = useCopy();
  const linkCopy = useCopy();
  const copyVal = resolveCarmelLinks(getMessageText(message), "");
  const isUser = isUserMessage(message);
  const items = [
    copyVal && [
      "copy",
      msgCopy.copied ? i18n._("Copied") : i18n._("Copy message"),
      msgCopy.copied ? CheckIcon : CopyIcon,
      () =>
        void msgCopy
          .copy(copyVal)
          .then((ok) => !ok && toast.error(i18n._("Unable to copy message"))),
    ],
    permalink && [
      "link",
      linkCopy.copied ? i18n._("Link copied") : i18n._("Copy link"),
      linkCopy.copied ? CheckIcon : LinkIcon,
      () =>
        void linkCopy
          .copy(permalink)
          .then((ok) => !ok && toast.error(i18n._("Unable to copy link"))),
    ],
    onFork && ["fork", i18n._("Fork from this message"), GitForkIcon, () => onFork(message)],
    onEdit &&
      (isUser || isEditableAssistantMessage(message)) && [
        "edit",
        i18n._("Edit message"),
        PencilIcon,
        () => onEdit(message),
      ],
    onRetry &&
      isUser && ["retry", i18n._("Retry from this message"), RotateCcwIcon, () => onRetry(message)],
  ].filter(Boolean) as Array<[string, string, typeof CopyIcon, () => void]>;

  return (
    <div className="coarse-pointer-visible flex h-6 items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
      {items.map(([key, label, icon, onClick]) => (
        <IconBtn key={key} icon={icon} size="icon-xs" label={label} onClick={onClick} />
      ))}
    </div>
  );
}

function MessageReferences({ message }: { message: AgentMessage }) {
  const { i18n } = useLingui();
  const refs = getMessageReferences(message);
  const agentId = useContext(WorkspaceFileLinkAgentContext);
  const { sessionId } = useParams();
  const [params] = useSearchParams();
  if (!refs.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1" aria-label={i18n._("Message references")}>
      {refs.map((ref) => {
        const label = referenceLabel(ref);
        const href =
          ref.kind === "agent"
            ? `/agents/${encodeURIComponent(ref.agentId)}/home`
            : ref.kind === "session"
              ? `/agents/${encodeURIComponent(ref.agentId)}/sessions/${encodeURIComponent(ref.sessionId)}`
              : agentId
                ? workspaceChatPath(
                    agentFilesPath(agentId, ref.path === "." ? "" : ref.path),
                    sessionId ?? params.get("chat") ?? undefined,
                  )
                : undefined;
        return (
          <Badge
            key={referenceKey(ref)}
            variant="outline"
            className="max-w-full"
            asChild={Boolean(href)}
          >
            {href ? (
              <Link to={href} title={label}>
                <AtSignIcon />
                <span className="truncate">{label}</span>
              </Link>
            ) : (
              <span title={label}>{label}</span>
            )}
          </Badge>
        );
      })}
    </div>
  );
}

function CollaborationReplyCard({
  reply,
}: {
  reply: NonNullable<ReturnType<typeof collaborationReply>>;
}) {
  const { i18n } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const agent = useHarnessStore((s) => s.agents.find((a) => a.id === reply.agentId));
  const long = reply.answer.length > 400 || reply.answer.split("\n").length > 4;
  const link = reply.taskId
    ? `/agents/${reply.agentId}/tasks/${reply.taskId}?from=home`
    : reply.sessionId
      ? `/agents/${reply.agentId}/sessions/${reply.sessionId}`
      : undefined;
  return (
    <Card data-collaboration-reply={reply.id} className="min-w-0 gap-3">
      <CardHeader>
        <CardTitle className="flex min-w-0 items-center gap-2">
          <AgentAvatar agent={agent} className="size-7" />
          <span className="min-w-0 break-words">
            {agent?.name ?? reply.agentName ?? i18n._("Agent")}
          </span>
        </CardTitle>
        {link && (
          <CardAction>
            <Button asChild variant="ghost" size="sm">
              <Link to={link}>
                <ArrowUpRightIcon data-icon="inline-start" />
                {reply.taskId ? i18n._("Open task") : i18n._("Open conversation")}
              </Link>
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        <div className={cn("min-w-0", long && !expanded && "line-clamp-3")} data-reply-content>
          <MarkdownContent content={reply.answer} />
        </div>
      </CardContent>
      {long && (
        <CardFooter>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? (
              <ChevronUpIcon data-icon="inline-start" />
            ) : (
              <ChevronDownIcon data-icon="inline-start" />
            )}
            {expanded ? i18n._("Show less") : i18n._("Show more")}
          </Button>
        </CardFooter>
      )}
    </Card>
  );
}

function CollaborationActivity({
  agentId,
  items,
  onRefresh,
}: {
  agentId: string;
  items: readonly CollaborationSummary[];
  onRefresh: () => Promise<unknown>;
}) {
  const { i18n } = useLingui();
  const agents = useHarnessStore((s) => s.agents);
  if (!items.length) return null;
  return (
    <div className="flex flex-col gap-3 py-3">
      {items.map((row) => {
        const peer = row.sourceAgentId === agentId ? row.targetAgentId : row.sourceAgentId;
        const link = row.targetIssueId
          ? `/agents/${row.targetAgentId}/tasks/${row.targetIssueId}`
          : row.targetSessionId
            ? `/agents/${row.targetAgentId}/sessions/${row.targetSessionId}`
            : undefined;
        return (
          <details
            key={row.id}
            data-collaboration-activity={row.id}
            className="rounded-lg border p-3"
          >
            <summary className="cursor-pointer text-sm">
              {agents.find((a) => a.id === peer)?.name ?? i18n._("Agent")} ·{" "}
              {i18n._(collabStatuses[row.status])}
            </summary>
            <div className="flex flex-col gap-3 pt-3">
              <MarkdownContent content={row.request} />
              {row.answer && <MarkdownContent content={row.answer} />}
              <div className="flex gap-2">
                {link && (
                  <Button asChild variant="link" size="sm">
                    <Link to={link}>{i18n._("Open")}</Link>
                  </Button>
                )}
                {row.sourceAgentId === agentId && ["queued", "working"].includes(row.status) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      void api
                        .cancelCollaboration(agentId, row.id)
                        .then(() => onRefresh())
                        .catch((e) => showError(i18n._("Unable to stop collaboration"), e))
                    }
                  >
                    {i18n._("Stop")}
                  </Button>
                )}
              </div>
            </div>
          </details>
        );
      })}
    </div>
  );
}
