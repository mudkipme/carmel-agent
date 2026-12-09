import {
  CompactionEntry,
  CompactionTask,
  DEFAULT_COMPACTION_POLICY,
  LiveDoc,
  defineExtension,
  hook,
} from "@earendil-works/pi-durable";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";

export function compactionSettingsForWindow(
  contextWindow: number,
  kind: "session" | "home" = "session",
  fixedTokens = 0,
) {
  const d = DEFAULT_COMPACTION_POLICY;
  const policy = {
    ...d,
    reserveTokens: Math.min(d.reserveTokens, Math.max(1, Math.floor(contextWindow / 4))),
    keepRecentTokens: Math.min(d.keepRecentTokens, Math.max(0, Math.floor(contextWindow / 3))),
    backgroundTokens: Math.min(d.backgroundTokens, Math.max(0, Math.floor(contextWindow / 10))),
  };
  if (kind !== "home") return policy;
  const available = Math.max(0, contextWindow - policy.reserveTokens - fixedTokens);
  const bgThreshold = fixedTokens + Math.min(48_000, Math.max(1, Math.floor(available / 2)));
  return {
    ...policy,
    keepRecentTokens: Math.min(12_000, Math.floor(available / 5)),
    backgroundTokens: Math.max(0, contextWindow - policy.reserveTokens - bgThreshold),
  };
}

export function homeCompactionExtension(contextWindow: number, fixedTokens = 0) {
  const available = Math.max(
    0,
    contextWindow - compactionSettingsForWindow(contextWindow).reserveTokens - fixedTokens,
  );
  return defineExtension({
    name: "carmel.home-compaction",
    hooks: [
      hook(CompactionTask, {
        async beforeCompact(compaction, api, context) {
          if (compaction.reason !== "threshold") return;
          const live = await api.snapshot(LiveDoc, api.conversationId, context);
          if (live?.compactions?.find((item) => item.taskId === api.taskId)?.blocking !== false)
            return;
          const tokens = compaction.entries
            .filter((e) => e.kind !== CompactionEntry.kind)
            .flatMap((e) => e.model ?? [])
            .filter((m) => m.role !== "system")
            .reduce((total, m) => total + estimateMessageTokens(m), 0);
          if (tokens < Math.min(8_000, Math.max(1, Math.floor(available / 8))))
            return { kind: "decline" };
        },
      }),
    ],
  });
}

export type ContextPressureLevel = "warning" | "critical";
export type ContextPressureNotice = {
  readonly level: ContextPressureLevel;
  readonly message: string;
};

export const OVERFLOW_RECOVERED =
  "This session filled its context window mid-turn. It was compacted and the request was retried.";

export function describeUnrecoveredOverflow(piCompacted: boolean): ContextPressureNotice {
  return {
    level: "critical",
    message: piCompacted
      ? "This session filled its context window mid-turn and compaction did not recover it. Move to a model with a larger window, or start a new session."
      : "This turn is too large for this model's context window, and there is no older history to summarize. Move to a model with a larger window, or start a new session.",
  };
}

export function describeCompactionFailure(reason: string): ContextPressureNotice {
  return {
    level: "warning",
    message: `Automatic compaction failed (${reason}). The conversation history is unchanged; compaction will be retried when needed.`,
  };
}
