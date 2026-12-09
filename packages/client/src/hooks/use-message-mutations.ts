import { useLingui } from "@lingui/react";
import type { AgentMessage } from "@carmel-agent/shared/pi";
import {
  isEditableAssistantMessage,
  isUserMessage,
  updateAssistantMessageContent,
  updateUserMessageContent,
  type Session,
  type UserMessageEditOptions,
} from "@carmel-agent/shared";
import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  findMessageIndex,
  getEditableUserImages,
  getMessageText,
  type EditableUserImage,
} from "@/components/chat/chat-utils";
import type { RemoteAgent } from "@/lib/remote-agent";
import { showError } from "@/lib/errors";
import { useHarnessStore } from "@/store/harness-store";

export type MessageEditState = {
  message: AgentMessage;
  draft: string;
  kind: "user" | "assistant";
  images: EditableUserImage[];
  removedKeys: Set<string>;
};

export function useMessageMutations(
  agentRef: React.RefObject<RemoteAgent | null>,
  sessionRef: React.RefObject<Session>,
) {
  const { i18n } = useLingui();
  const navigate = useNavigate();
  const truncateSessionMessages = useHarnessStore((s) => s.truncateSessionMessages);
  const editSessionMessage = useHarnessStore((s) => s.editSessionMessage);
  const forkSession = useHarnessStore((s) => s.forkSession);
  const [editingMessage, setEditingMessage] = useState<MessageEditState | null>(null);

  const resolveTarget = useCallback(
    (message: AgentMessage, guard?: (m: AgentMessage) => boolean) => {
      const activeAgent = agentRef.current;
      const snapshot = activeAgent?.getSnapshot();
      if (!activeAgent || !snapshot || snapshot.isStreaming || (guard && !guard(message)))
        return null;
      const currentMessages = [...snapshot.messages];
      const index = findMessageIndex(currentMessages, message);
      const entryId = index >= 0 ? sessionRef.current.messageEntryIds[index] : undefined;
      return entryId ? { activeAgent, currentMessages, index, entryId } : null;
    },
    [agentRef, sessionRef],
  );

  const applyOptimistic = useCallback(
    async (
      activeAgent: RemoteAgent,
      nextMessages: AgentMessage[],
      commit: () => Promise<Session>,
      options?: { afterCommit?: () => Promise<void>; errorMessage?: string },
    ): Promise<boolean> => {
      const prevMessages = activeAgent.getSnapshot().messages;
      const prevEntryIds = activeAgent.getMessageEntryIds();
      activeAgent.setMessages(nextMessages);
      let saved: Session;
      try {
        saved = await commit();
      } catch (error) {
        activeAgent.setMessages(prevMessages, prevEntryIds);
        showError(options?.errorMessage ?? i18n._("Unable to update messages"), error);
        return false;
      }
      sessionRef.current = saved;
      activeAgent.setMessages(saved.messages, saved.messageEntryIds);
      try {
        await options?.afterCommit?.();
      } catch (error) {
        showError(i18n._("Unable to continue the conversation"), error);
      }
      return true;
    },
    [sessionRef, i18n],
  );

  const retryFromMessage = useCallback(
    async (message: AgentMessage) => {
      const t = resolveTarget(message, isUserMessage);
      if (!t) return false;
      await applyOptimistic(
        t.activeAgent,
        t.currentMessages.slice(0, t.index + 1),
        () =>
          truncateSessionMessages(
            sessionRef.current.id,
            t.entryId,
            t.activeAgent.getSnapshot().thinkingLevel,
          ),
        {
          afterCommit: async () => void (await t.activeAgent.continue()),
          errorMessage: i18n._("Unable to retry message"),
        },
      );
    },
    [applyOptimistic, i18n, resolveTarget, sessionRef, truncateSessionMessages],
  );

  const saveUserMessage = useCallback(
    async (
      message: AgentMessage,
      content: string,
      submit: boolean,
      removals?: UserMessageEditOptions,
    ) => {
      const t = resolveTarget(message, isUserMessage);
      if (!t) return false;
      const edited = updateUserMessageContent(t.currentMessages[t.index]!, content, removals);
      const next = submit
        ? [...t.currentMessages.slice(0, t.index), edited]
        : t.currentMessages.map((item, i) => (i === t.index ? edited : item));
      return applyOptimistic(
        t.activeAgent,
        next,
        () =>
          editSessionMessage(sessionRef.current.id, t.entryId, content, {
            truncate: submit,
            thinkingLevel: t.activeAgent.getSnapshot().thinkingLevel,
            ...removals,
          }),
        {
          afterCommit: submit ? async () => void (await t.activeAgent.continue()) : undefined,
          errorMessage: i18n._("Unable to save message"),
        },
      );
    },
    [applyOptimistic, editSessionMessage, i18n, resolveTarget, sessionRef],
  );

  const saveAssistantMessage = useCallback(
    async (message: AgentMessage, content: string) => {
      const t = resolveTarget(message, isEditableAssistantMessage);
      if (!t) return false;
      const edited = updateAssistantMessageContent(t.currentMessages[t.index]!, content);
      return applyOptimistic(
        t.activeAgent,
        t.currentMessages.map((item, i) => (i === t.index ? edited : item)),
        () => editSessionMessage(sessionRef.current.id, t.entryId, content, { truncate: false }),
        { errorMessage: i18n._("Unable to save assistant message") },
      );
    },
    [applyOptimistic, editSessionMessage, i18n, resolveTarget, sessionRef],
  );

  const forkFromMessage = useCallback(
    async (message: AgentMessage) => {
      const t = resolveTarget(message);
      if (!t) return;
      try {
        const fork = await forkSession(sessionRef.current.id, t.entryId);
        navigate(`/agents/${fork.agentId}/sessions/${fork.id}`);
      } catch (error) {
        showError(i18n._("Unable to fork session"), error);
      }
    },
    [forkSession, i18n, navigate, resolveTarget, sessionRef],
  );

  const editMessage = useCallback((message: AgentMessage) => {
    const assistant = message.role === "assistant";
    setEditingMessage({
      message,
      draft: getMessageText(message),
      kind: assistant ? "assistant" : "user",
      images: assistant ? [] : getEditableUserImages(message),
      removedKeys: new Set(),
    });
  }, []);

  return {
    editingMessage,
    editMessage,
    forkFromMessage,
    retryFromMessage,
    saveAssistantMessage,
    saveUserMessage,
    setEditingMessage,
  };
}
