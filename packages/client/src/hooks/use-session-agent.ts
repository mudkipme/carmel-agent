import { useLingui } from "@lingui/react";
import {
  clampThinkingLevel,
  type Api,
  type ImageContent,
  type Model,
  type ThinkingLevel,
} from "@carmel-agent/shared/pi";
import {
  resolveModelRef,
  type AgentConfig,
  type MessageReference,
  type ModelRef,
  type Session,
  type UserRequest,
} from "@carmel-agent/shared";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { showError } from "@/lib/errors";
import { type AgentSnapshot, type PromptOutcome, RemoteAgent } from "@/lib/remote-agent";
import { prependOlderHistoryPage, type TranscriptState } from "@/lib/remote-agent-state";
import { updateConnection } from "@/lib/update-connection";
import { useHarnessStore } from "@/store/harness-store";

const EMPTY_SNAPSHOT: AgentSnapshot = {
  messages: [],
  messageEntryIds: [],
  streamingMessage: undefined,
  pendingToolCalls: new Set(),
  queuedInputs: [],
  isStreaming: false,
  hasPendingWork: false,
  connection: { status: "connected" },
  userRequests: [],
  model: undefined as unknown as Model<Api>,
  thinkingLevel: "off",
  errorMessage: undefined,
  contextPressure: undefined,
};

export function useSessionAgent(agentConfig: AgentConfig, session: Session, modelRef: ModelRef) {
  const { i18n } = useLingui();
  const connectSession = useHarnessStore((s) => s.connectSession);
  const resolvedModel = useMemo(() => resolveModelRef(modelRef), [modelRef]);
  const agentRef = useRef<RemoteAgent | null>(null);
  const sessionRef = useRef(session);
  const seedRef = useRef(session.messages);
  const modelRefSeed = useRef({ modelRefId: modelRef.id, model: resolvedModel });
  const [agent, setAgent] = useState<RemoteAgent | null>(null);

  const subscribe = useCallback(
    (cb: () => void) => agent?.subscribeStore(cb) ?? (() => {}),
    [agent],
  );
  const getSnap = useCallback(() => agent?.getSnapshot() ?? EMPTY_SNAPSHOT, [agent]);
  const snapshot = useSyncExternalStore(subscribe, getSnap);

  useEffect(() => {
    sessionRef.current = session;
    seedRef.current = session.messages;
  }, [session]);
  useEffect(() => {
    modelRefSeed.current = { modelRefId: modelRef.id, model: resolvedModel };
  }, [modelRef.id, resolvedModel]);

  useEffect(() => {
    let cancelled = false;
    let active: RemoteAgent | undefined;
    let refreshPending = false;
    const mount = (auth: Session, pendingWork?: boolean, userRequests?: UserRequest[]) => {
      const { modelRefId, model } = modelRefSeed.current;
      const next = new RemoteAgent({
        agentId: agentConfig.id,
        sessionId: auth.id,
        modelRefId,
        model,
        thinkingLevel: clampThinkingLevel(model, auth.thinkingLevel),
        messages: auth.messages,
        messageEntryIds: auth.messageEntryIds,
        home: auth.home,
        olderCursor: auth.olderCursor,
        pendingWork,
        userRequests,
        onConnection: (c) => {
          sessionRef.current = c.session;
        },
        onHistoryPage: (page) => {
          const st = {
            ...sessionRef.current,
            loadedEarlier: false,
            historyOnly: false,
          } as unknown as TranscriptState;
          prependOlderHistoryPage(st, page);
          sessionRef.current = {
            ...sessionRef.current,
            messages: st.messages,
            messageEntryIds: st.messageEntryIds,
            olderCursor: st.olderCursor,
          };
        },
        onRunComplete: async () => {
          const c = await connectSession(auth.id);
          if (cancelled || active !== next) return;
          sessionRef.current = c.session;
          seedRef.current = c.session.messages;
          next.applyConnectionSnapshot(c);
        },
      });
      active = agentRef.current = next;
      setAgent(next);
      if (refreshPending) void next.refreshHome().catch(() => {});
      return next;
    };

    void connectSession(session.id).then(
      (c) => {
        if (cancelled) return;
        sessionRef.current = c.session;
        seedRef.current = c.session.messages;
        const mounted = mount(c.session, c.pendingWork, c.userRequests);
        if (c.activeRun)
          void mounted.attachToRun(
            c.activeRun.runId,
            c.session.messages,
            c.activeRun.eventCursor,
            c.runProgress,
          );
      },
      () => !cancelled && mount({ ...sessionRef.current, messages: seedRef.current }),
    );

    const unsub = updateConnection.subscribe(["sessions", "homes"], () => {
      if (active) void active.refreshHome().catch(() => {});
      else refreshPending = true;
    });
    return () => {
      unsub();
      cancelled = true;
      if (active) seedRef.current = active.getSnapshot().messages;
      active?.detach();
      agentRef.current = null;
      setAgent(null);
    };
  }, [agentConfig.id, connectSession, session.id, session.home]);

  const sendMessage = useCallback(
    async (
      text: string,
      images?: ImageContent[],
      references?: MessageReference[],
      mode?: "followUp" | "steer",
    ): Promise<PromptOutcome> =>
      agentRef.current
        ? agentRef.current.prompt(text, images, references, mode)
        : { status: "rejected", error: i18n._("Not connected to this conversation yet.") },
    [i18n],
  );

  return { agent, agentRef, resolvedModel, sendMessage, sessionRef, snapshot };
}

export function useModelSelection({
  agent,
  agentRef,
  modelRef,
  resolvedModel,
  session,
  snapshot,
}: {
  agent: RemoteAgent | null;
  agentRef: React.RefObject<RemoteAgent | null>;
  modelRef: ModelRef;
  resolvedModel: ReturnType<typeof resolveModelRef>;
  session: Session;
  snapshot: AgentSnapshot;
}) {
  const { i18n } = useLingui();
  const updateSession = useHarnessStore((s) => s.updateSession);

  useEffect(() => {
    if (!agent || snapshot.isStreaming) return;
    const effective = clampThinkingLevel(resolvedModel, session.thinkingLevel);
    if (snapshot.model !== resolvedModel) agent.setModel(modelRef.id, resolvedModel, effective);
    else if (snapshot.thinkingLevel !== effective) agent.setThinkingLevel(effective);
  }, [
    agent,
    modelRef.id,
    resolvedModel,
    session.thinkingLevel,
    snapshot.isStreaming,
    snapshot.model,
    snapshot.thinkingLevel,
  ]);

  return {
    selectModel: async (nextModelRef: ModelRef) => {
      const nextModel = resolveModelRef(nextModelRef);
      agentRef.current?.setModel(
        nextModelRef.id,
        nextModel,
        clampThinkingLevel(nextModel, session.thinkingLevel),
      );
      try {
        await updateSession(session.id, { modelRefId: nextModelRef.id });
      } catch (error) {
        showError(i18n._("Unable to change model"), error);
      }
    },
    setThinkingLevel: (level: ThinkingLevel) => {
      agentRef.current?.setThinkingLevel(level);
      void updateSession(session.id, { thinkingLevel: level }).catch((error: unknown) =>
        showError(i18n._("Unable to change thinking level"), error),
      );
    },
  };
}
