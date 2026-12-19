import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { LiveState } from "@earendil-works/pi-durable";
import type { ApiSchemas } from "./api.ts";

export type AgentRunOutcome = "succeeded" | "failed" | "cancelled" | "interrupted";
export type AgentRunResult = { outcome: AgentRunOutcome; detail?: string };
export type AgentRunFinishedEvent = { type: "run_finished"; result: AgentRunResult };
export type QueuedInputItem = ApiSchemas["QueuedInputItem"];

export type AgentRunEvent =
  | { type: "live_update"; ops: readonly Op[] }
  | { type: "queue_update"; items: QueuedInputItem[] }
  | { type: "message_end"; message: AgentMessage }
  | { type: "turn_end"; errorMessage?: string }
  | { type: "context_pressure"; level: "warning" | "critical"; message: string }
  | { type: "run_recovered"; message: string }
  | { type: "agent_end" }
  | AgentRunFinishedEvent;

export type AgentRunEventEnvelope = { sequence: number; event: AgentRunEvent };
export type ActiveAgentRunSummary = { runId: string; sessionId: string; eventCursor: number };

export type RunProgress = {
  live?: LiveState;
  queuedInputs?: QueuedInputItem[];
  errorMessage?: string;
  contextPressure?: { level: "warning" | "critical"; message: string };
};

export function applyRunProgress(progress: RunProgress, event: AgentRunEvent): RunProgress {
  switch (event.type) {
    case "live_update":
      return { ...progress, live: applyImmutable<LiveState>(progress.live ?? {}, event.ops) };
    case "queue_update":
      return { ...progress, queuedInputs: event.items };
    case "run_finished":
      return { ...progress, live: undefined, queuedInputs: undefined };
    case "turn_end":
      return event.errorMessage ? { ...progress, errorMessage: event.errorMessage } : progress;
    case "context_pressure":
      return { ...progress, contextPressure: { level: event.level, message: event.message } };
    case "run_recovered":
      return {
        ...progress,
        errorMessage: undefined,
        contextPressure: { level: "warning", message: event.message },
      };
    default:
      return progress;
  }
}

export const stateTopics = [
  "workspace",
  "sessions",
  "subtasks",
  "homes",
  "tasks",
  "issues",
  "knowledge",
  "integrations",
  "browser",
] as const;
export type StateTopic = (typeof stateTopics)[number];

export type UpdateClientMessage =
  | { type: "watch_run"; id: string; runId: string; after: number }
  | { type: "unwatch_run"; id: string };

export type UpdateServerMessage =
  | { type: "ready"; epoch: string; revision: number }
  | { type: "state_changed"; revision: number; topics: StateTopic[] }
  | { type: "run_open"; id: string; status: 200 | 400 | 404 | 409 }
  | { type: "run_event"; id: string; envelope: AgentRunEventEnvelope }
  | { type: "run_close"; id: string };

export const browserClipboardLimit = 16384;
export type BrowserControlState = {
  phase: "agent" | "pausing" | "waiting" | "human";
  reason?: string;
  controllerName?: string;
  revision: number;
};
export type BrowserTab = { id: string; title: string; url: string; active: boolean };
export type BrowserFrame = {
  type: "frame";
  seq: number;
  data: string;
  metadata: {
    deviceWidth: number;
    deviceHeight: number;
    pageScaleFactor?: number;
    offsetTop?: number;
  };
};
export type BrowserServerMessage =
  | BrowserFrame
  | { type: "control"; state: BrowserControlState; hasControl: boolean }
  | { type: "ready" }
  | { type: "status"; connected: boolean }
  | { type: "tabs"; tabs: BrowserTab[] }
  | { type: "url"; url: string }
  | { type: "clipboard_result"; requestId: string; text?: string; error?: string }
  | { type: "error"; message: string };

export type BrowserClientMessage =
  | { type: "clipboard"; requestId: string; operation: "copy"; text?: never }
  | { type: "clipboard"; requestId: string; operation: "paste"; text: string }
  | { type: "take_control" | "resume" | "release_input" }
  | { type: "ack"; seq: number }
  | { type: "navigate"; url: string }
  | { type: "tab"; id: string }
  | { type: "back" | "forward" | "reload" }
  | {
      type: "input_mouse";
      eventType: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel";
      x: number;
      y: number;
      button?: "left" | "right" | "middle";
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
      buttons?: number;
      modifiers?: number;
    }
  | {
      type: "input_keyboard";
      eventType: "keyDown" | "keyUp" | "char";
      key?: string;
      code?: string;
      text?: string;
      modifiers?: number;
      windowsVirtualKeyCode?: number;
    };
