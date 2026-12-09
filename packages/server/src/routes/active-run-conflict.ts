import type { ActiveAgentRunSummary } from "@carmel-agent/shared";
import { RouteResponseError } from "../openapi/routes.ts";
import { activeRunLeaseConflict } from "../services/active-run-lease.ts";

export function assertNoActiveRun(
  run: (ActiveAgentRunSummary & { background?: boolean }) | undefined,
) {
  if (!run) return;
  throw new RouteResponseError(
    409,
    activeRunLeaseConflict(run),
    run.background ? undefined : { "x-agent-run-id": run.runId },
  );
}
