export type FailureCategory =
  | "aborted"
  | "auth"
  | "quota"
  | "context_overflow"
  | "tool_history"
  | "model_unavailable"
  | "transient"
  | "unknown";

export type TurnFailure = {
  readonly category: FailureCategory;
  readonly retryable: boolean;
  readonly summary: string;
  readonly remedy?: string;
  readonly detail: string;
};

export type TurnFailureInput = {
  readonly message: string;
  readonly aborted?: boolean;
  readonly transientHint?: boolean;
  readonly overflowHint?: boolean;
};

// Ordered most specific first (quota can mention 429; overflow is decided by Pi's overflowHint).
const PATTERNS: readonly [FailureCategory, RegExp][] = [
  [
    "tool_history",
    /tool_use\b[^\n]{0,80}tool_result|tool_result\b[^\n]{0,80}tool_use|unexpected[^\n]{0,20}tool_use_id|invalid[^\n]{0,20}tool.?(?:use|call|result)|messages with role ['"]?tool['"]?|tool_call_id (?:did not|does not|not found)/i,
  ],
  [
    "quota",
    /insufficient_quota|exceeded your current quota|billing|payment required|\b402\b|out of budget|usage limit reached|credit balance|balance is insufficient/i,
  ],
  [
    "auth",
    /\b401\b|\b403\b|unauthori[sz]ed|authentication|invalid[^\n]{0,12}api[_ -]?key|permission denied|expired[^.]{0,15}token|invalid[^.]{0,15}credential|OAuth/i,
  ],
  [
    "model_unavailable",
    /model[^\n]{0,40}(?:not found|does not exist|is not supported|unavailable|not available)|unknown model|no such model/i,
  ],
  [
    "transient",
    /overloaded|rate.?limit|too many requests|\b429\b|\b5[0-9]{2}\b|service.?unavailable|server.?error|timed? ?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed|network/i,
  ],
];

const COPY: Record<FailureCategory, readonly [summary: string, remedy?: string]> = {
  aborted: ["The run was stopped."],
  auth: [
    "The model provider rejected the request as unauthorized.",
    "Ask an administrator to re-check this provider's credentials in Settings → Providers.",
  ],
  quota: [
    "The model provider refused the request for quota or billing reasons.",
    "The provider account is out of quota or credit. Use a different model, or top the account up.",
  ],
  context_overflow: [
    "The model provider rejected the request as too large for its context window.",
    "The session is too large for this model's context window. Compaction runs automatically, so if this repeats, move to a model with a larger window or start a new session.",
  ],
  tool_history: [
    "The model provider rejected this session's tool-call history as malformed.",
    "The session's tool history is not in a state the provider accepts. Fork or truncate at the last complete exchange to continue.",
  ],
  model_unavailable: [
    "The model provider does not serve this model.",
    "Check this model's entry in Settings → Models against what the provider actually serves.",
  ],
  transient: [
    "The model provider failed to answer.",
    "A temporary provider problem. Send the message again.",
  ],
  unknown: ["The run failed."],
};

const MAX_CLASSIFIABLE_TRANSIENT_CHARS = 8_192;
const MAX_DETAIL_CHARS = 400;

export function stripIncidentalIds(text: string): string {
  return text
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
    .replace(
      /\b(?:req(?:uest)?|trace|correlation|span|event)[-_ ]?id\s*[:=]\s*[A-Za-z0-9._-]{6,}/gi,
      "",
    );
}

export function redactFailureDetail(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, "$1 [REDACTED]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,})\b/g,
      "[REDACTED]",
    )
    .replace(
      /([?&](?:key|api[_-]?key|token|access[_-]?token|secret|password|sig|signature|auth)=)[^&#\s"'<>]+/gi,
      "$1[REDACTED]",
    )
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[REDACTED]@")
    .replace(
      /("(?:api[_-]?key|authorization|x-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret)"\s*:\s*")([^"]{6,})(")/gi,
      "$1[REDACTED]$3",
    );
}

export function classifyTurnFailure(input: TurnFailureInput): TurnFailure {
  const raw = input.message.trim();
  const detail = redactFailureDetail(raw);
  const category: FailureCategory = input.aborted
    ? "aborted"
    : input.overflowHint
      ? "context_overflow"
      : (PATTERNS.find(([, re]) => re.test(stripIncidentalIds(raw)))?.[0] ??
        (raw.length <= MAX_CLASSIFIABLE_TRANSIENT_CHARS && input.transientHint
          ? "transient"
          : "unknown"));
  const [summary, remedy] = COPY[category];
  return {
    category,
    retryable: category === "transient",
    summary,
    ...(remedy ? { remedy } : {}),
    detail,
  };
}

export function formatTurnFailure(failure: TurnFailure): string {
  if (failure.category === "unknown") return failure.detail || COPY.unknown[0];
  const parts = [failure.summary, ...(failure.remedy ? [failure.remedy] : [])];
  if (failure.detail && !failure.summary.includes(failure.detail)) {
    const collapsed = failure.detail.replace(/\s+/g, " ").trim();
    parts.push(
      `(${collapsed.length <= MAX_DETAIL_CHARS ? collapsed : `${collapsed.slice(0, MAX_DETAIL_CHARS - 1)}…`})`,
    );
  }
  return parts.join(" ");
}
