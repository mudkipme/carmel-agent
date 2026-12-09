import type { AgentRunResult } from "@carmel-agent/shared";

export type RunAbortReason = "user" | "guard" | "shutdown";
export type TurnEnd = { stopReason: string; detail?: string; empty?: boolean };

export const INTERRUPTED_DETAIL = "The server stopped before this run finished.";

export class RunOutcome {
  #thrown?: string;
  #lastTurn?: TurnEnd;
  #persistenceFailure?: string;

  recordTurnEnd(turn: TurnEnd) {
    this.#lastTurn = turn;
  }

  recordThrown(detail: string) {
    this.#thrown ??= detail;
  }

  recordPersistenceFailure(detail: string) {
    this.#persistenceFailure ??= detail;
  }

  result(abortReason?: RunAbortReason): AgentRunResult {
    const ended = this.#endedAs(abortReason);
    if (!this.#persistenceFailure || ended.outcome === "failed") return ended;
    return {
      outcome: "failed",
      detail: `The run's result could not be saved: ${this.#persistenceFailure}`,
    };
  }

  #endedAs(abortReason?: RunAbortReason): AgentRunResult {
    if (abortReason === "user") return { outcome: "cancelled" };
    if (abortReason === "shutdown") return { outcome: "interrupted", detail: INTERRUPTED_DETAIL };
    if (abortReason === "guard")
      return { outcome: "failed", detail: this.#thrown ?? "The run guard stopped this run." };
    if (this.#thrown) return { outcome: "failed", detail: this.#thrown };
    if (this.#lastTurn?.stopReason === "error")
      return {
        outcome: "failed",
        detail: this.#lastTurn.detail ?? "The provider returned an error.",
      };
    if (this.#lastTurn?.stopReason === "aborted")
      return { outcome: "failed", detail: this.#lastTurn.detail ?? "The turn was aborted." };
    if (this.#lastTurn?.stopReason === "stop" && this.#lastTurn.empty)
      return { outcome: "failed", detail: "The model returned an empty response." };
    return { outcome: "succeeded" };
  }
}
