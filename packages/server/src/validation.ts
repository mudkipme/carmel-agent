import { ZodError } from "zod";

export function isValidationError(error: unknown) {
  return error instanceof ZodError;
}

export function validationErrorMessage(error: unknown) {
  if (!(error instanceof ZodError)) return "Invalid request body.";
  const issue = error.issues[0];
  if (!issue) return "Invalid request body.";
  const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue.message}`;
}
