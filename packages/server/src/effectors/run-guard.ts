export type RunGuardLimits = { readonly maxToolCalls: number; readonly stallTimeoutMs: number };
export const DEFAULT_RUN_GUARD_LIMITS: RunGuardLimits = {
  maxToolCalls: 250,
  stallTimeoutMs: 15 * 60_000,
};

export type RunGuardStopReason = "tool_ceiling" | "stalled";
export type RunGuardStop = {
  readonly reason: RunGuardStopReason;
  readonly message: string;
  readonly toolCalls: number;
  readonly idleMs: number;
};

export class RunGuard {
  readonly #limits: RunGuardLimits;
  readonly #now: () => number;
  #toolCalls = 0;
  #lastActivityAt: number;
  #stop?: RunGuardStop;

  constructor(limits: RunGuardLimits = DEFAULT_RUN_GUARD_LIMITS, now: () => number = Date.now) {
    this.#limits = limits;
    this.#now = now;
    this.#lastActivityAt = now();
  }

  recordActivity() {
    this.#lastActivityAt = this.#now();
  }

  recordToolCall(): RunGuardStop | undefined {
    this.recordActivity();
    if (++this.#toolCalls <= this.#limits.maxToolCalls) return undefined;
    return this.#record(
      "tool_ceiling",
      `This run was stopped after ${this.#limits.maxToolCalls} tool calls.`,
    );
  }

  poll(): RunGuardStop | undefined {
    if (this.#stop) return this.#stop;
    const idleMs = this.#now() - this.#lastActivityAt;
    if (idleMs < this.#limits.stallTimeoutMs) return undefined;
    return this.#record(
      "stalled",
      `This run was stopped after ${Math.round(idleMs / 60_000)} minutes without progress.`,
    );
  }

  get stop() {
    return this.#stop;
  }

  get toolCalls() {
    return this.#toolCalls;
  }

  // First stop wins so teardown events cannot overwrite the original reason.
  #record(reason: RunGuardStopReason, message: string): RunGuardStop {
    return (this.#stop ??= {
      reason,
      message,
      toolCalls: this.#toolCalls,
      idleMs: this.#now() - this.#lastActivityAt,
    });
  }
}

export class RunGuardError extends Error {
  constructor(readonly stop: RunGuardStop) {
    super(stop.message);
    this.name = "RunGuardError";
  }
}
