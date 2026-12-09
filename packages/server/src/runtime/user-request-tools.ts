import { z } from "zod";
import {
  defineSignal,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, oneOf } from "@earendil-works/pi-schema";
import { questionInputSchema, secretRequestInputSchema } from "@carmel-agent/shared";
import {
  cancelCallUserRequest,
  consumeCallUserRequest,
  createUserRequest,
  findCallUserRequest,
} from "../services/user-requests.ts";
import {
  findAvailableSecret,
  promoteSessionSecret,
  readSessionSecrets,
  readEnvironmentSecretEnv,
} from "../services/environment-secrets.ts";
import { createSecretRedactor, redactText, redactValue } from "./sandbox/redaction.ts";
import { errorMessage } from "../errors.ts";
import { defineJsonTool } from "./tools.ts";

export const UserRequestResponse = defineSignal({
  name: "carmel.user-request",
  version: 1,
  schema: obj({ status: oneOf(["answered", "cancelled", "expired"]) }),
});
export const USER_REQUEST_SIGNAL_KEY = "response";

type RequestContext = { sessionId: string; userId: string; bash: boolean };

const requestCall = (context: RequestContext, api: ToolExecutionApi) => ({
  sessionId: context.sessionId,
  conversationId: String(api.conversationId),
  callId: String(api.taskId),
});

const park = (expiresAt: number): ToolPark => ({
  kind: "sleep",
  signals: [UserRequestResponse.key(USER_REQUEST_SIGNAL_KEY)],
  until: expiresAt,
});

function respond(context: RequestContext, api: ToolExecutionApi): ToolExecutionResult {
  const response = consumeCallUserRequest(requestCall(context, api));
  return {
    output: [{ type: "text", text: response.text }],
    details: { userRequestId: response.id, userRequestReceipt: response.receipt },
  };
}

export function createUserRequestTools(context: RequestContext): ToolRegistration[] {
  const cancel = async (_args: unknown, api: ToolExecutionApi) =>
    cancelCallUserRequest(requestCall(context, api));
  const question = defineJsonTool({
    name: "ask_user_question",
    description:
      "Ask the user to choose options or give a text answer, for choices or clarification. Waits until the user answers, declines, or the request expires, and returns the response; a decline or expiry does not authorize asking again. Call directly, outside codemode. Never ask for credentials here; use request_secret.",
    schema: questionInputSchema,
    callers: ["model"],
    executionMode: "sequential",
    replay: "safe",
    raw: true,
    cancel,
    execute: (input, api) =>
      api.wake
        ? respond(context, api)
        : park(createUserRequest(requestCall(context, api), "question", input).expiresAt),
  });
  if (!context.bash) return [question];
  return [
    question,
    defineJsonTool({
      name: "request_secret",
      description:
        "Request a credential through a private form, never in chat. It is session-scoped by default and available to bash as the named environment variable. Returns metadata at once if already configured; otherwise waits until the user supplies or declines it. Call directly, outside codemode.",
      schema: secretRequestInputSchema,
      callers: ["model"],
      executionMode: "sequential",
      replay: "safe",
      raw: true,
      cancel,
      execute: (input, api) => {
        if (api.wake) return respond(context, api);
        const call = requestCall(context, api);
        const saved = findCallUserRequest(call);
        if (saved) return park(saved.expiresAt);
        const credential = !input.replaceExisting
          ? findAvailableSecret(context.sessionId, input.name)
          : undefined;
        if (credential)
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  ...credential,
                  usage: `Use $${input.name} in bash. Never print, encode, or save its value.`,
                }),
              },
            ],
            details: credential,
          };
        return park(createUserRequest(call, "secret", input).expiresAt);
      },
    }),
    defineJsonTool({
      name: "promote_secret",
      description:
        "Move a session credential to this agent's reusable credentials without reading its value, when the user intends reuse across future sessions; already-authorized reuse needs no extra confirmation. On a shared agent only the owner may promote, and its other runners can then use the credential. Never overwrites an existing agent credential. secretRef is the id returned by request_secret or the credential-available receipt.",
      schema: z.object({ secretRef: z.string().min(1) }).strict(),
      callers: ["model"],
      executionMode: "sequential",
      replay: "safe",
      includeDetails: true,
      execute: ({ secretRef }) =>
        promoteSessionSecret(context.userId, context.sessionId, secretRef),
    }),
  ];
}

export function redactSessionSecrets(
  tool: ToolRegistration,
  sessionId: string,
  environmentId: string,
): ToolRegistration {
  return {
    ...tool,
    async execute(args, api, context) {
      const secrets = readEnvironmentSecretEnv(environmentId, sessionId);
      if (!secrets.length) return tool.execute(args, api, context);
      // Bash streams are scrubbed by the sandbox before spilling/retaining output.
      const scrubbedByEnv = tool.name === "bash";
      const scrub = (v: unknown) => redactValue(v, secrets);
      const stream = createSecretRedactor(secrets);
      const decoder = new TextDecoder();
      try {
        const result = await tool.execute(
          args,
          {
            ...api,
            outputWindow: scrubbedByEnv ? api.outputWindow : undefined,
            output(chunk, skipped) {
              if (scrubbedByEnv) return api.output(chunk, skipped);
              const safe = stream.push(
                typeof chunk === "string"
                  ? decoder.decode() + chunk
                  : decoder.decode(chunk, { stream: true }),
              );
              if (safe) api.output(safe);
            },
            details: (value, ctx) => api.details(scrub(value) as never, ctx),
            diagnostic: (value) => api.diagnostic(scrub(value) as never),
          },
          context,
        );
        return result.kind ? result : (scrub(result) as typeof result);
      } catch (error) {
        throw new Error(redactText(errorMessage(error, "Tool failed."), secrets));
      } finally {
        const tail = stream.push(decoder.decode()) + stream.flush();
        if (tail) api.output(tail);
      }
    },
  };
}

export const userRequestInstructions = (bash: boolean) =>
  bash
    ? "Credentials come only through request_secret, never chat. Refer to them by environment variable name; never print, encode, persist, commit, or send them anywhere but their intended service, never enable shell tracing around them, and never silently replace them."
    : undefined;

export function userRequestCredentialsInstruction(
  userId: string,
  sessionId: string,
  bash: boolean,
) {
  if (!bash) return undefined;
  const secrets = readSessionSecrets(userId, sessionId);
  return secrets.length ? `Available credential metadata: ${JSON.stringify(secrets)}.` : undefined;
}
