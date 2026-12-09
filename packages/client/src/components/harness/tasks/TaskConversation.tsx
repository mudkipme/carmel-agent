import { i18n as globalI18n } from "@lingui/core";
import { useLingui } from "@lingui/react";
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import type { AgentConfig, IssueNote, ModelRef, Session } from "@carmel-agent/shared";
import type { AgentMessage } from "@carmel-agent/shared/pi";
import { ChatMessages } from "@/components/chat/ChatMessages";
import { ContextPressureNotice } from "@/components/chat/ContextPressureNotice";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useSessionAgent } from "@/hooks/use-session-agent";
import { api } from "@/lib/api";
import { useHarnessStore } from "@/store/harness-store";
import { ResourceError, ResourceLoading } from "../ResourceFeedback";

const NO_PENDING_TOOL_CALLS: ReadonlySet<string> = new Set();

export function TaskConversation({
  agent,
  sessionId,
  notes,
}: {
  agent: AgentConfig;
  sessionId: string;
  notes: IssueNote[];
}) {
  const { i18n } = useLingui();
  const modelRefs = useHarnessStore((s) => s.modelRefs);
  const {
    data: connection,
    error,
    refresh,
  } = useRemoteResource({
    key: `conversation:${sessionId}`,
    topics: ["sessions"],
    load: (signal) => api.getSessionConnection(sessionId, signal),
  });
  const session = connection?.session;
  const modelRef = modelRefs.find((m) => m.id === session?.modelRefId);
  if (!session)
    return error ? (
      <ResourceError
        error={error}
        title={i18n._("Unable to load conversation")}
        onRetry={refresh}
      />
    ) : (
      <ResourceLoading label={i18n._("Connecting to conversation")} />
    );
  if (!modelRef)
    return (
      <TaskTranscript
        agentId={agent.id}
        sessionId={sessionId}
        messages={withNotes(session.messages, notes)}
        pendingToolCalls={NO_PENDING_TOOL_CALLS}
        isStreaming={false}
      />
    );
  return (
    <ConnectedConversation agent={agent} session={session} modelRef={modelRef} notes={notes} />
  );
}

function ConnectedConversation({
  agent: config,
  session,
  modelRef,
  notes,
}: {
  agent: AgentConfig;
  session: Session;
  modelRef: ModelRef;
  notes: IssueNote[];
}) {
  const { i18n } = useLingui();
  const { agent, snapshot } = useSessionAgent(config, session, modelRef);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      {snapshot.errorMessage && !snapshot.isStreaming ? (
        <ResourceError
          error={snapshot.errorMessage}
          title={i18n._("Unable to refresh conversation")}
          onRetry={() => void agent?.refreshHome()}
        />
      ) : null}
      {snapshot.contextPressure ? (
        <ContextPressureNotice pressure={snapshot.contextPressure} />
      ) : null}
      <TaskTranscript
        agentId={config.id}
        sessionId={session.id}
        messages={withNotes(snapshot.messages, notes)}
        streamingMessage={snapshot.streamingMessage}
        pendingToolCalls={snapshot.pendingToolCalls}
        nestedTools={snapshot.nestedTools}
        isStreaming={snapshot.isStreaming}
      />
    </div>
  );
}

function withNotes(messages: AgentMessage[], notes: IssueNote[]): AgentMessage[] {
  const merged = [...messages];
  for (const note of notes.filter((n) => n.kind === "note" && n.delivery !== "delivered")) {
    const label =
      note.delivery === "queued"
        ? globalI18n._("Update queued")
        : note.delivery === "not_delivered"
          ? globalI18n._("Update saved · Not delivered")
          : globalI18n._("Saved note");
    const index = merged.findIndex(
      (m) => "timestamp" in m && typeof m.timestamp === "number" && m.timestamp > note.createdAt,
    );
    merged.splice(index < 0 ? merged.length : index, 0, {
      role: "user",
      content: `${label}\n\n${note.body}`,
      timestamp: note.createdAt,
    });
  }
  return merged;
}

function TaskTranscript(props: ComponentProps<typeof ChatMessages>) {
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (following.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [props.messages, props.streamingMessage]);
  return (
    <div
      ref={scroll}
      data-task-conversation
      className="min-h-0 flex-1 overflow-y-auto"
      onScroll={() => {
        const el = scroll.current;
        if (el && el.clientHeight > 0)
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
      }}
    >
      <div className="mx-auto w-full max-w-[var(--line-width)] px-4 py-5">
        <ChatMessages {...props} />
      </div>
    </div>
  );
}
