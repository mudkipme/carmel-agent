import type { AgentMessage as SessionMessage } from "@earendil-works/pi-agent-core";

export type BranchMessage = { readonly entryId: string; readonly message: SessionMessage };
export type ToolCallRef = {
  readonly entryId: string;
  readonly toolCallId: string;
  readonly toolName: string;
};
export type BranchDefect =
  | ({ readonly kind: "unanswered_tool_call" } & ToolCallRef)
  | ({ readonly kind: "orphan_tool_result" } & ToolCallRef);

export type CutPointCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly unanswered: readonly ToolCallRef[];
      readonly safeEntryId: string | null;
    };

function stepOpen(
  open: Map<string, ToolCallRef>,
  { entryId, message }: BranchMessage,
): ToolCallRef | undefined {
  const m = message as {
    role?: unknown;
    content?: unknown;
    toolCallId?: unknown;
    toolName?: unknown;
  };
  if (m.role === "assistant" && Array.isArray(m.content)) {
    for (const part of m.content as Array<{ type?: unknown; id?: unknown; name?: unknown }>) {
      if (part.type === "toolCall" && typeof part.id === "string") {
        open.set(part.id, {
          entryId,
          toolCallId: part.id,
          toolName: typeof part.name === "string" ? part.name : "unknown",
        });
      }
    }
  }
  if (m.role === "toolResult" && typeof m.toolCallId === "string" && !open.delete(m.toolCallId)) {
    return {
      entryId,
      toolCallId: m.toolCallId,
      toolName: typeof m.toolName === "string" ? m.toolName : "unknown",
    };
  }
  return undefined;
}

export function inspectBranchIntegrity(entries: readonly BranchMessage[]): BranchDefect[] {
  const defects: BranchDefect[] = [];
  const open = new Map<string, ToolCallRef>();
  for (const entry of entries) {
    const orphan = stepOpen(open, entry);
    if (orphan) defects.push({ kind: "orphan_tool_result", ...orphan });
  }
  for (const call of open.values()) defects.push({ kind: "unanswered_tool_call", ...call });
  return defects;
}

export function checkCutPoint(entries: readonly BranchMessage[], entryId: string): CutPointCheck {
  const cutIndex = entries.findIndex((entry) => entry.entryId === entryId);
  if (cutIndex < 0) return { ok: true };
  const open = new Map<string, ToolCallRef>();
  for (let i = 0; i <= cutIndex; i++) stepOpen(open, entries[i]!);
  if (open.size === 0) return { ok: true };
  const unanswered = [...open.values()];
  let safeEntryId: string | null = null;
  for (let i = cutIndex + 1; i < entries.length; i++) {
    stepOpen(open, entries[i]!);
    if (open.size === 0) {
      safeEntryId = entries[i]!.entryId;
      break;
    }
  }
  return { ok: false, unanswered, safeEntryId };
}

export function describeCutPointRejection(check: Extract<CutPointCheck, { ok: false }>) {
  const names = [...new Set(check.unanswered.map((c) => c.toolName))].join(", ");
  const plural = check.unanswered.length === 1 ? "call" : "calls";
  const remedy = check.safeEntryId
    ? " Cut at the entry that returns them instead."
    : " No later entry in this branch returns them.";
  return `Cutting here would leave ${check.unanswered.length} unanswered tool ${plural} (${names}), which providers reject.${remedy}`;
}
