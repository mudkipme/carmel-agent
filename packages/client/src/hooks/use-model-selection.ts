import { useLingui } from "@lingui/react";
import { clampThinkingLevel, type ThinkingLevel } from "@carmel-agent/shared/pi";
import { useEffect } from "react";
import { showError } from "@/lib/errors";
import type { AgentSnapshot, RemoteAgent } from "@/lib/remote-agent";
import { useHarnessStore } from "@/store/harness-store";
import { resolveModelRef, type ModelRef, type Session } from "@carmel-agent/shared";

export function useModelSelection(options: {
  agent: RemoteAgent | null;
  agentRef: React.RefObject<RemoteAgent | null>;
  modelRef: ModelRef;
  resolvedModel: ReturnType<typeof resolveModelRef>;
  session: Session;
  snapshot: AgentSnapshot;
}) {
  const { i18n } = useLingui();
  const { agent, agentRef, modelRef, resolvedModel, session, snapshot } = options;
  const updateSession = useHarnessStore((state) => state.updateSession);

  useEffect(() => {
    if (!agent || snapshot.isStreaming) return;
    const effective = clampThinkingLevel(resolvedModel, session.thinkingLevel);
    if (snapshot.model !== resolvedModel) {
      agent.setModel(modelRef.id, resolvedModel, effective);
    } else if (snapshot.thinkingLevel !== effective) {
      agent.setThinkingLevel(effective);
    }
  }, [
    agent,
    modelRef.id,
    resolvedModel,
    session.thinkingLevel,
    snapshot.isStreaming,
    snapshot.model,
    snapshot.thinkingLevel,
  ]);

  const selectModel = async (nextModelRef: ModelRef) => {
    const activeAgent = agentRef.current;
    const nextModel = resolveModelRef(nextModelRef);
    const effective = clampThinkingLevel(nextModel, session.thinkingLevel);
    activeAgent?.setModel(nextModelRef.id, nextModel, effective);
    try {
      await updateSession(session.id, { modelRefId: nextModelRef.id });
    } catch (error) {
      showError(i18n._("Unable to change model"), error);
    }
  };

  const setThinkingLevel = (level: ThinkingLevel) => {
    agentRef.current?.setThinkingLevel(level);
    // Persist it too: the next connection snapshot reads the stored level and
    // would otherwise silently revert the choice.
    void updateSession(session.id, { thinkingLevel: level }).catch((error: unknown) =>
      showError(i18n._("Unable to change thinking level"), error),
    );
  };
  return { selectModel, setThinkingLevel };
}
