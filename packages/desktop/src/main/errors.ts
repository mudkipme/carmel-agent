import type { AppError, ErrorCode } from "../shared/types.ts";

export class DesktopError extends Error {
  readonly code: ErrorCode;
  readonly detail?: string;

  constructor(code: ErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

export function toAppError(error: unknown): AppError {
  if (error instanceof DesktopError) return { code: error.code, detail: error.detail };
  return {
    code: "command-failed",
    detail: error instanceof Error ? error.message : String(error),
  };
}
