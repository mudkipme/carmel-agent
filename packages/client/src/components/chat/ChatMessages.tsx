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
import { clientHost } from "@/lib/client-host";
import { showError } from "@/lib/errors";
import { agentFilesPath } from "@/lib/file-links";
import { issueLinkFromHome } from "@/lib/issue-navigation";
import { subtaskLinkTarget } from "@/lib/subtask-navigation";
import { cn } from "@/lib/utils";
import { workspaceChatPath } from "@/lib/workspace-layout";
import { useHarnessStore } from "@/store/harness-store";
import { GenerativeUiContext } from "./generative-ui-context";
import { MarkdownContent } from "./MarkdownContent";
import { ImagePreview, ImagePreviewList, ToolCallView } from "./ToolCallView";
import { ActionBtn, IconBtn } from "./ui-kit";
import {
  buildToolResultsById,
  collaborationOriginIndex,
  formatUsage,
  getMessageImages,
  getMessageText,
} from "./chat-utils";
import { WorkspaceFileLinkAgentContext } from "./workspace-file-links";

const userRequestTools = new Set(["ask_user_question", "request_secret"]);
const collabStatuses = {
  proposed: /*i18n*/ "Proposed",
  queued: /*i18n*/ "Queued",
  working: /*i18n*/ "Working",
  answered: /*i18n*/ "Answered",
  failed: /*i18n*/ "Failed",
  cancelled: /*i18n*/ "Cancelled",
};

type MsgEntry<M extends AgentMessage = AgentMessage> = {
  message: M;
  index: number;
  key: string;
  entryId?: string;
};
type DisplayPart =
  | AssistantMsg["content"][number]
  | { type: "image"; data?: string; url?: string; mimeType: string };
type MsgHandlers = {
  pendingToolCalls: ReadonlySet<string>;
  nestedTools?: readonly NestedToolSlot[];
  highlightedEntryId?: string;
  renderCompletedSecret?: (requestId: string) => ReactNode;
  onEditMessage?: (message: AgentMessage) => void;
  onRetryMessage?: (message: AgentMessage) => void;
  onForkMessage?: (message: AgentMessage) => void;
  onSuggestMessage?: (text: string) => void;
};
type ChatMessagesProps = MsgHandlers & {
  transcriptRef?: React.Ref<HTMLDivElement>;
  agentId?: string;
  sessionId?: string;
  messages: AgentMessage[];
  messageEntryIds?: readonly string[];
  streamingMessage?: AgentMessage;
  isStreaming: boolean;
  collapseRunDetails?: boolean;
};
type MsgCtxValue = MsgHandlers & {
  toolResultsById: Map<string, ToolResultMessage>;
  generativeUi: boolean;
  pathname: string;
};

const MsgCtx = createContext<MsgCtxValue>(null!);
const hasText = (m: AssistantMsg) => m.content.some((p) => p.type === "text" && p.text.trim());
const hasAnswer = (m: AssistantMsg) =>
  hasText(m) || m.content.some((p) => (p as { type: string }).type === "image");
const targetLink = (agentId: string, taskId?: string | null, sessionId?: string | null, q = "") =>
  taskId
    ? `/agents/${agentId}/tasks/${taskId}${q}`
    : sessionId
      ? `/agents/${agentId}/sessions/${sessionId}`
      : undefined;

const EntryWrap = (p: { entryId?: string; highlighted?: boolean; children: ReactNode }) => (
  <div
    data-scroll-anchor
    data-entry-id={p.entryId}
    className={cn(
      "group flex min-w-0 flex-col gap-1 rounded-lg transition-colors",
      p.highlighted && "bg-primary/10 py-2 ring-1 ring-primary/40",
    )}
  >
    {p.children}
  </div>
);

export const ChatMessages = memo(function ChatMessages(props: ChatMessagesProps) {
  const { agentId, sessionId, messages, messageEntryIds, streamingMessage, isStreaming } = props;
  const collapseRunDetails = props.collapseRunDetails ?? true;
  const { pathname } = useLocation();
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
  const ctx = useMemo<MsgCtxValue>(
    () => ({
      toolResultsById,
      pendingToolCalls: props.pendingToolCalls,
      nestedTools: props.nestedTools,
      highlightedEntryId: props.highlightedEntryId,
      renderCompletedSecret: props.renderCompletedSecret,
      onEditMessage: props.onEditMessage,
      onRetryMessage: props.onRetryMessage,
      onForkMessage: props.onForkMessage,
      onSuggestMessage: props.onSuggestMessage,
      generativeUi,
      pathname,
    }),
    [
      toolResultsById,
      props.pendingToolCalls,
      props.nestedTools,
      props.highlightedEntryId,
      props.renderCompletedSecret,
      props.onEditMessage,
      props.onRetryMessage,
      props.onForkMessage,
      props.onSuggestMessage,
      generativeUi,
      pathname,
    ],
  );

  const entries = useMemo(() => {
    const list =
      streamingMessage && streamingMessage.role !== "toolResult"
        ? [...messages, streamingMessage]
        : messages;
    const seen = new Map<string, number>();
    const out: MsgEntry[] = [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const message = list[i]!;
      const base = `${message.role}:${message.timestamp ?? "none"}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      const id = i < messages.length ? messageEntryIds?.[i] : undefined;
      out[i] = {
        message,
        index: i,
        key: `${base}:${n}`,
        entryId: !id || /^(pending|submission):/.test(id) ? undefined : id,
      };
    }
    return out;
  }, [messages, streamingMessage, messageEntryIds]);

  const segments: Array<MsgEntry | MsgEntry[]> = collapseRunDetails
    ? entries.reduce<Array<MsgEntry | MsgEntry[]>>((acc, e) => {
        if (e.message.role === "user" || e.message.role === "homeNotice") acc.push(e);
        else if (Array.isArray(acc.at(-1))) (acc.at(-1) as MsgEntry[]).push(e);
        else acc.push([e]);
        return acc;
      }, [])
    : entries;

  const activity = new Map<number, CollaborationSummary[]>();
  const allMessages = entries.map((e) => e.message);
  for (const row of collaborations.data ?? []) {
    if (row.sourceSessionId !== sessionId && row.targetSessionId !== sessionId) continue;
    const origin = collaborationOriginIndex(allMessages, row.id);
    if (origin < 0) continue;
    const anchor = segments.findIndex((s) =>
      Array.isArray(s) ? s.some((e) => e.index === origin) : s.index === origin,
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
      <div ref={props.transcriptRef} className="flex min-w-0 flex-col gap-5">
        {segments.map((seg, i) =>
          Array.isArray(seg) ? (
            <Fragment key={`run:${seg[0]!.key}`}>
              {renderActivity(i)}
              <CollapsedRun
                messages={seg}
                active={isStreaming && i === segments.length - 1}
                isStreaming={isStreaming}
                streamingMessage={streamingMessage}
              />
            </Fragment>
          ) : (
            <Fragment key={`message:${seg.key}`}>
              {seg.message.role === "assistant" ? (
                <AssistantMessage
                  message={seg.message as AssistantMsg}
                  entryId={seg.entryId}
                  streaming={isStreaming && seg.message === streamingMessage}
                  hidePendingToolCalls={isStreaming && seg.message !== streamingMessage}
                />
              ) : seg.message.role === "user" || seg.message.role === "homeNotice" ? (
                <MessageItem message={seg.message} entryId={seg.entryId} />
              ) : null}
              {renderActivity(i)}
            </Fragment>
          ),
        )}
      </div>
    </MsgCtx>
  );
});

function CollapsedRun(p: {
  messages: MsgEntry[];
  active: boolean;
  isStreaming: boolean;
  streamingMessage?: AgentMessage;
}) {
  const { i18n } = useLingui();
  const { highlightedEntryId } = useContext(MsgCtx);
  const [expanded, setExpanded] = useState(false);
  const workId = useId();
  const assistants: MsgEntry<AssistantMsg>[] = [];
  let toolCalls = 0;
  let failedTools = 0;
  let thought = false;
  for (const e of p.messages) {
    if (e.message.role === "assistant") {
      assistants.push(e as MsgEntry<AssistantMsg>);
      for (const part of e.message.content) {
        if (part.type === "toolCall") toolCalls += 1;
        else if (part.type === "thinking" && part.thinking.trim()) thought = true;
      }
    } else if (e.message.role === "toolResult" && e.message.isError) failedTools += 1;
  }
  const answer = [...assistants].reverse().find((e) => hasAnswer(e.message));
  const hitWork = Boolean(
    highlightedEntryId && p.messages.some((e) => e !== answer && e.entryId === highlightedEntryId),
  );
  useEffect(() => {
    if (hitWork) setExpanded(true);
  }, [hitWork]);

  const last = assistants.at(-1);
  const renderItem = (e: MsgEntry<AssistantMsg>, hide?: boolean) => (
    <AssistantMessage
      key={e.key}
      message={e.message}
      entryId={e.entryId}
      streaming={p.isStreaming && e.message === p.streamingMessage}
      hidePendingToolCalls={p.isStreaming && e.message !== p.streamingMessage}
      hideAnswer={hide && e === answer}
      hideRunEnding={hide && e === last}
    />
  );
  if (
    !toolCalls &&
    !thought &&
    !p.active &&
    !assistants.some((e) => e !== answer && hasText(e.message))
  ) {
    return <>{assistants.map((e) => renderItem(e))}</>;
  }

  const summary = [
    toolCalls > 0 &&
      i18n._("{count, plural, one {# tool call} other {# tool calls}}", { count: toolCalls }),
    thought && i18n._("thinking"),
  ]
    .filter(Boolean)
    .join(" · ");
  const currentTool = p.active
    ? last?.message.content.filter((x): x is ToolCall => x.type === "toolCall").at(-1)?.name
    : undefined;
  const label = p.active
    ? currentTool
      ? i18n._("Working · {currentTool}", { currentTool })
      : i18n._("Working")
    : expanded
      ? i18n._("Hide work")
      : i18n._("Show work");
  const ToggleIcon = p.active ? Loader2Icon : ChevronRightIcon;

  return (
    <div data-scroll-anchor className="flex min-w-0 flex-col gap-3">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={workId}
        className="mx-1 flex min-h-8 w-fit max-w-[calc(100%-0.5rem)] items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => setExpanded((v) => !v)}
      >
        <ToggleIcon
          className={cn(
            "size-3.5 shrink-0",
            p.active
              ? "animate-spin text-primary motion-reduce:animate-none"
              : cn("transition-transform", expanded && "rotate-90"),
          )}
        />
        <span className="truncate">{summary ? `${label} · ${summary}` : label}</span>
        {failedTools > 0 && (
          <span className="shrink-0 text-destructive">
            <Trans>{failedTools} failed</Trans>
          </span>
        )}
      </button>
      {expanded && (
        <div id={workId} className="mx-3 flex min-w-0 flex-col gap-2 border-l border-border pl-3">
          {assistants.map((e) => renderItem(e, true))}
        </div>
      )}
      {answer && (
        <AssistantMessage
          message={answer.message}
          entryId={answer.entryId}
          answerOnly
          streaming={p.active}
        />
      )}
      {last && <RunEnding message={last.message} abortedLabel={<Trans>Interrupted</Trans>} inset />}
    </div>
  );
}

const RunEnding = (p: { message: AssistantMsg; abortedLabel: ReactNode; inset?: boolean }) =>
  p.message.stopReason === "error" && p.message.errorMessage ? (
    <div
      className={cn(
        "flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive",
        p.inset && "mx-4",
      )}
    >
      <AlertCircleIcon />
      <span>{p.message.errorMessage}</span>
    </div>
  ) : p.message.stopReason === "aborted" ? (
    <div className={cn("text-sm italic text-destructive", p.inset && "px-4")}>{p.abortedLabel}</div>
  ) : null;

const MessageItem = memo(function MessageItem(p: { message: AgentMessage; entryId?: string }) {
  const { message, entryId } = p;
  const { i18n } = useLingui();
  const location = useLocation();
  const { highlightedEntryId } = useContext(MsgCtx);
  const highlighted = Boolean(entryId && entryId === highlightedEntryId);
  const wrap = (body: ReactNode) => (
    <div data-scroll-anchor data-entry-id={entryId}>
      {body}
    </div>
  );

  if (message.role === "homeNotice") {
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
    const reply = collaborationReply(message);
    if (reply) return wrap(<CollaborationReplyCard reply={reply} />);
    const issue = homeIssueUpdate(message);
    if (issue) {
      const state = describeIssue({ ...issue, running: false });
      return wrap(
        <Link
          to={targetLink(issue.agentId, issue.id, null, "?from=home")!}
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
        </Link>,
      );
    }
    const legacy = message.text.match(/\[Open helper\]\((\/agents\/[^\s)]+\/helpers\/\d+)\)/);
    if (legacy) {
      return wrap(
        <Button asChild variant="outline">
          <Link
            to={subtaskLinkTarget(legacy[1]!, location) ?? legacy[1]!}
            replace
            preventScrollReset
          >
            <Trans>View subtask result</Trans>
          </Link>
        </Button>,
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

  const receipt = getUserRequestReceipt(message);
  if (receipt) return wrap(<UserRequestReceiptView receipt={receipt} />);
  const text = getMessageText(message);
  const skill = parseSkillInvocation(text);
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
          ) : (
            text && <MarkdownContent content={text} />
          )}
          <MessageReferences message={message} />
          <ImagePreviewList
            images={getMessageImages(message)}
            alt={i18n._("Image")}
            caption={i18n._("Image")}
            className="mt-3"
          />
        </div>
      </div>
      <div className="flex justify-end px-3">
        <MessageActions message={message} entryId={entryId} />
      </div>
    </EntryWrap>
  );
});

function UserRequestReceiptView({ receipt }: { receipt: UserRequestReceipt }) {
  const { i18n } = useLingui();
  const { renderCompletedSecret } = useContext(MsgCtx);
  const isSecret = receipt.kind === "secret";
  const completed = isSecret ? renderCompletedSecret?.(receipt.requestId) : null;
  if (completed) return <div className="px-3">{completed}</div>;
  const answered = receipt.status === "answered";
  const status = answered
    ? isSecret
      ? i18n._("Credential provided")
      : i18n._("Answered")
    : receipt.status === "cancelled"
      ? i18n._("Declined")
      : receipt.status === "expired"
        ? i18n._("Expired")
        : i18n._("Unavailable");
  const title = isSecret ? (
    <code>{receipt.name}</code>
  ) : answered ? (
    i18n._("Answer sent")
  ) : (
    i18n._("Question response")
  );
  const desc = isSecret ? (
    !answered ? (
      i18n._("This request did not make a credential available to the agent.")
    ) : receipt.scope === "agent" ? (
      i18n._("Saved for reuse across sessions in this environment.")
    ) : (
      i18n._("Provided for this session only.")
    )
  ) : (
    <>
      <span>{receipt.question}</span>
      {answered && <span className="whitespace-pre-wrap">{receipt.answer}</span>}
    </>
  );
  return (
    <div className="px-3" data-testid="user-request-receipt">
      <Alert>
        {isSecret ? <KeyRoundIcon /> : <MessageSquareTextIcon />}
        <AlertTitle className="flex flex-wrap items-center gap-2">
          {title}
          <Badge variant="secondary">{status}</Badge>
        </AlertTitle>
        <AlertDescription>{desc}</AlertDescription>
      </Alert>
    </div>
  );
}

const AssistantMessage = memo(function AssistantMessage(p: {
  message: AssistantMsg;
  entryId?: string;
  streaming: boolean;
  hidePendingToolCalls?: boolean;
  hideAnswer?: boolean;
  hideRunEnding?: boolean;
  answerOnly?: boolean;
}) {
  const { message, streaming, answerOnly } = p;
  const { i18n } = useLingui();
  const ctx = useContext(MsgCtx);
  const view = useMemo(
    () => (ctx.generativeUi ? { streaming, onSuggestMessage: ctx.onSuggestMessage } : null),
    [ctx.generativeUi, streaming, ctx.onSuggestMessage],
  );
  const wrapId = p.hideAnswer ? undefined : p.entryId;
  const usageText = !answerOnly && !streaming ? formatUsage(message.usage) : "";
  const content = (message.content as DisplayPart[]).filter((part) =>
    answerOnly
      ? part.type === "text" || part.type === "image"
      : part.type !== "toolCall" &&
        (!p.hideAnswer || (part.type !== "text" && part.type !== "image")),
  );
  const toolCalls = answerOnly
    ? []
    : message.content.filter((part): part is ToolCall => part.type === "toolCall");
  const lastText = content.reduce(
    (n, part, i) => (part.type === "text" && part.text.trim() ? i : n),
    -1,
  );
  const actions = (
    <div className="mt-1">
      <MessageActions message={message} entryId={p.entryId} streaming={streaming} />
    </div>
  );

  return (
    <EntryWrap entryId={wrapId} highlighted={Boolean(wrapId && wrapId === ctx.highlightedEntryId)}>
      <div className={cn("flex min-w-0 flex-col px-3 text-sm", answerOnly ? "gap-2" : "gap-3")}>
        {content.map((part, i) =>
          part.type === "text" && part.text.trim() ? (
            <div key={i} className="flex min-w-0 flex-col gap-1">
              <GenerativeUiContext value={view}>
                <MarkdownContent content={part.text} />
              </GenerativeUiContext>
              {i === lastText && actions}
            </div>
          ) : part.type === "thinking" && part.thinking.trim() ? (
            <ThinkingDetails key={i} thinking={part.thinking} streaming={streaming} />
          ) : part.type === "image" ? (
            <div key={i}>
              <ImagePreview image={part} alt={i18n._("Image")} caption={i18n._("Image")} />
            </div>
          ) : null,
        )}
        {answerOnly && lastText === -1 && actions}
        {toolCalls.map((tc) => {
          const pending = ctx.pendingToolCalls.has(tc.id);
          const result = ctx.toolResultsById.get(tc.id);
          if (p.hidePendingToolCalls && pending && !result) return null;
          const receipt = result && getUserRequestReceipt(result);
          if (receipt) return <UserRequestReceiptView key={tc.id} receipt={receipt} />;
          if (!result && userRequestTools.has(tc.name)) return null;
          return (
            <ToolCallView
              key={tc.id}
              toolCall={tc}
              result={result}
              nestedTools={ctx.nestedTools?.filter((s) => s.parentCallId === tc.id)}
              pending={pending}
              streaming={streaming}
              aborted={message.stopReason === "aborted" && !result}
            />
          );
        })}
        {usageText && (
          <div className="text-[11px] text-muted-foreground/80 tabular-nums">{usageText}</div>
        )}
        {!answerOnly && !p.hideRunEnding && (
          <RunEnding message={message} abortedLabel={<Trans>Request aborted</Trans>} />
        )}
      </div>
    </EntryWrap>
  );
});

function ThinkingDetails({ thinking, streaming }: { thinking: string; streaming: boolean }) {
  const [dismissed, setDismissed] = useState(false);
  return (
    <details
      className="thinking-details min-w-0 rounded-lg bg-muted/50 px-3 py-2 text-muted-foreground"
      open={streaming && !dismissed}
      onToggle={(e) => streaming && setDismissed(!e.currentTarget.open)}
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

function MessageActions(p: { message: AgentMessage; entryId?: string; streaming?: boolean }) {
  const { message, entryId, streaming } = p;
  const { i18n } = useLingui();
  const { onEditMessage, onRetryMessage, onForkMessage, pathname } = useContext(MsgCtx);
  const msgCopy = useCopy();
  const linkCopy = useCopy();
  const copyVal = resolveCarmelLinks(getMessageText(message), "");
  const permalink =
    entryId && clientHost.webOrigin
      ? `${clientHost.webOrigin}${pathname}?entry=${encodeURIComponent(entryId)}`
      : undefined;
  const isUser = isUserMessage(message);
  const copy = (c: ReturnType<typeof useCopy>, val: string, err: string) => () =>
    void c.copy(val).then((ok) => !ok && toast.error(err));
  const items = [
    copyVal && [
      msgCopy.copied ? CheckIcon : CopyIcon,
      msgCopy.copied ? i18n._("Copied") : i18n._("Copy message"),
      copy(msgCopy, copyVal, i18n._("Unable to copy message")),
    ],
    permalink && [
      linkCopy.copied ? CheckIcon : LinkIcon,
      linkCopy.copied ? i18n._("Link copied") : i18n._("Copy link"),
      copy(linkCopy, permalink, i18n._("Unable to copy link")),
    ],
    onForkMessage && [GitForkIcon, i18n._("Fork from this message"), () => onForkMessage(message)],
    !streaming &&
      onEditMessage &&
      (isUser || isEditableAssistantMessage(message)) && [
        PencilIcon,
        i18n._("Edit message"),
        () => onEditMessage(message),
      ],
    onRetryMessage &&
      isUser && [RotateCcwIcon, i18n._("Retry from this message"), () => onRetryMessage(message)],
  ].filter(Boolean) as Array<[typeof CopyIcon, string, () => void]>;

  return (
    <div className="coarse-pointer-visible flex h-6 items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
      {items.map(([icon, label, onClick], i) => (
        <IconBtn key={i} icon={icon} size="icon-xs" label={label} onClick={onClick} />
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
  const chatId = sessionId ?? params.get("chat") ?? undefined;
  const enc = encodeURIComponent;
  return (
    <div className="mt-2 flex flex-wrap gap-1" aria-label={i18n._("Message references")}>
      {refs.map((ref) => {
        const label = referenceLabel(ref);
        const href =
          ref.kind === "agent"
            ? `/agents/${enc(ref.agentId)}/home`
            : ref.kind === "session"
              ? `/agents/${enc(ref.agentId)}/sessions/${enc(ref.sessionId)}`
              : agentId
                ? workspaceChatPath(
                    agentFilesPath(agentId, ref.path === "." ? "" : ref.path),
                    chatId,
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
  const { pathname } = useLocation();
  const link = targetLink(reply.agentId, reply.taskId, reply.sessionId);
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
              <Link to={issueLinkFromHome(link, pathname)}>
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
          <ActionBtn
            icon={expanded ? ChevronUpIcon : ChevronDownIcon}
            aria-expanded={expanded}
            label={expanded ? i18n._("Show less") : i18n._("Show more")}
            onClick={() => setExpanded((v) => !v)}
          />
        </CardFooter>
      )}
    </Card>
  );
}

function CollaborationActivity(p: {
  agentId: string;
  items: readonly CollaborationSummary[];
  onRefresh: () => Promise<unknown>;
}) {
  const { i18n } = useLingui();
  const agents = useHarnessStore((s) => s.agents);
  const { pathname } = useLocation();
  return (
    <div className="flex flex-col gap-3 py-3">
      {p.items.map((row) => {
        const peer = row.sourceAgentId === p.agentId ? row.targetAgentId : row.sourceAgentId;
        const link = targetLink(row.targetAgentId, row.targetIssueId, row.targetSessionId);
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
                    <Link to={issueLinkFromHome(link, pathname)}>{i18n._("Open")}</Link>
                  </Button>
                )}
                {row.sourceAgentId === p.agentId &&
                  ["proposed", "queued", "working"].includes(row.status) && (
                    <ActionBtn
                      label={i18n._("Stop")}
                      onClick={() =>
                        void api
                          .cancelCollaboration(p.agentId, row.id)
                          .then(() => p.onRefresh())
                          .catch((e) => showError(i18n._("Unable to stop collaboration"), e))
                      }
                    />
                  )}
              </div>
            </div>
          </details>
        );
      })}
    </div>
  );
}
