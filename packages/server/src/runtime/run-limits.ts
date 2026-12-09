import { DEFAULT_RUN_GUARD_LIMITS, type RunGuardLimits } from "../effectors/run-guard.ts";

export const RUN_GUARD_POLL_MS = 30_000;
const positiveInt = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

export const runGuardLimits = (): RunGuardLimits => ({
  maxToolCalls: positiveInt(
    process.env.CARMEL_AGENT_MAX_TOOL_CALLS,
    DEFAULT_RUN_GUARD_LIMITS.maxToolCalls,
  ),
  stallTimeoutMs: positiveInt(
    process.env.CARMEL_AGENT_STALL_TIMEOUT_MS,
    DEFAULT_RUN_GUARD_LIMITS.stallTimeoutMs,
  ),
});

export const providerRequestTimeoutMs = () =>
  positiveInt(process.env.CARMEL_AGENT_REQUEST_TIMEOUT_MS, 10 * 60_000);
