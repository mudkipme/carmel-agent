import { createRoute, OpenAPIHono, type RouteConfig } from "@hono/zod-openapi";
import type { Context, Env } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z, type ZodType } from "zod";
import type { AuthVariables } from "../auth.ts";
import { HttpError } from "../errors.ts";
import { validationErrorMessage } from "../validation.ts";
import { ErrorSchema, OKSchema } from "./schemas.ts";

export class RouteResponseError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly body: Record<string, unknown>,
    readonly headers?: Record<string, string>,
  ) {
    super(typeof body.error === "string" ? body.error : "Request failed");
  }
}

export function createRouter<E extends Env = { Variables: AuthVariables }>() {
  const router = new OpenAPIHono<E>({
    defaultHook: (res, c) =>
      res.success ? undefined : c.json({ error: validationErrorMessage(res.error) }, 400),
  });
  router.onError((err, c) => {
    if (err instanceof RouteResponseError) {
      for (const [k, v] of Object.entries(err.headers ?? {})) c.header(k, v);
      return c.json(err.body, err.status);
    }
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    throw err;
  });
  return router;
}

export const json = <T extends ZodType>(schema: T, description = "Successful operation") => ({
  description,
  content: { "application/json": { schema } },
});
export const jsonBody = <T extends ZodType>(schema: T) => ({
  required: true,
  content: { "application/json": { schema } },
});

type Method = "get" | "post" | "put" | "patch" | "delete";
type QuerySchema =
  | { type: "string"; maxLength?: number; default?: string; enum?: string[] }
  | { type: "boolean" }
  | { type: "array"; items: { type: "string" } };
type QueryParam = {
  name: string;
  in: "query";
  required?: boolean;
  explode?: boolean;
  schema: QuerySchema;
};

export const queryParam = (
  name: string,
  schema: QuerySchema = { type: "string" },
  extra?: { required?: boolean; explode?: boolean },
): QueryParam => ({ name, in: "query", ...extra, schema });

type OkSpec = ZodType | true | readonly [ZodType, string];
type RouteOpts<B extends ZodType | undefined> = {
  summary?: string;
  description?: string;
  security?: Array<Record<string, string[]>>;
  middleware?: RouteConfig["middleware"];
  parameters?: RouteConfig["parameters"];
  q?: readonly (string | QueryParam)[];
  params?: z.ZodObject<z.ZodRawShape>;
  query?: z.ZodObject<z.ZodRawShape>;
  body?: B;
  requestBody?: RouteConfig["requestBody"];
  status?: number;
  ok?: OkSpec;
  okDesc?: string;
  errors?: readonly number[];
  responses?: RouteConfig["responses"];
};

type DefinedRoute<M extends Method, P extends string, B extends ZodType | undefined> = Omit<
  RouteConfig,
  "method" | "path" | "request"
> & {
  method: M;
  path: P;
  request: B extends ZodType
    ? { body: { required: true; content: { "application/json": { schema: B } } } }
    : Record<never, never>;
  getRoutingPath(): string;
};

export function pathParams(path: string) {
  const names = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
  return names.length ? z.object(Object.fromEntries(names.map((n) => [n, z.string()]))) : undefined;
}

export const errors = (...codes: number[]) => Object.fromEntries(codes.map((c) => [c, error]));

export function defineRoute<
  const M extends Method,
  const P extends string,
  B extends ZodType | undefined = undefined,
>(spec: { method: M; path: P; id: string; tag: string } & RouteOpts<B>): DefinedRoute<M, P, B> {
  const params = spec.params ?? pathParams(spec.path);
  const request: Record<string, unknown> = {};
  if (params) request.params = params;
  if (spec.query) request.query = spec.query;
  if (spec.body) request.body = jsonBody(spec.body);

  const responses: RouteConfig["responses"] = {};
  if (spec.ok === true) responses[spec.status ?? 200] = success;
  else if (Array.isArray(spec.ok)) responses[spec.status ?? 200] = json(spec.ok[0], spec.ok[1]);
  else if (spec.ok)
    responses[spec.status ?? 200] = json(spec.ok as ZodType, spec.okDesc ?? spec.id);
  for (const code of spec.errors ?? []) responses[code] = error;
  if (spec.responses) Object.assign(responses, spec.responses);

  const parameters =
    spec.parameters ?? spec.q?.map((p) => (typeof p === "string" ? queryParam(p) : p));
  return createRoute({
    method: spec.method,
    path: spec.path,
    operationId: spec.id,
    tags: [spec.tag],
    ...(spec.summary ? { summary: spec.summary } : {}),
    ...(spec.security ? { security: spec.security } : {}),
    ...(spec.description ? { description: spec.description } : {}),
    ...(spec.middleware ? { middleware: spec.middleware } : {}),
    ...(parameters ? { parameters } : {}),
    ...(spec.requestBody ? { requestBody: spec.requestBody } : {}),
    ...(Object.keys(request).length ? { request } : {}),
    responses,
  }) as unknown as DefinedRoute<M, P, B>;
}

export function forTag(tag: string, defaultErrors: readonly number[] = []) {
  return <
    const M extends Method,
    const P extends string,
    B extends ZodType | undefined = undefined,
  >(
    method: M,
    path: P,
    id: string,
    opts: RouteOpts<B> = {},
  ) => defineRoute({ method, path, id, tag, errors: defaultErrors, ...opts });
}

type ColonPath<P extends string> = P extends `${infer A}{${infer K}}${infer B}`
  ? `${A}:${K}${ColonPath<B>}`
  : P;
type TargetPath<T extends string> = T extends `${string} ${infer P} ${string}`
  ? ColonPath<P>
  : string;
type ValidCtx<E extends Env, T extends string, B extends ZodType | undefined> = Context<
  E,
  TargetPath<T>,
  B extends ZodType ? { out: { json: z.output<B> } } : Record<never, never>
>;
type RouteTarget = `${Uppercase<Method>} /${string} ${string}`;
type MountDefaults =
  | readonly number[]
  | { errors?: readonly number[]; middleware?: RouteConfig["middleware"]; okDesc?: string };

export function mount<E extends Env = { Variables: AuthVariables }>(
  route: OpenAPIHono<E>,
  tag: string,
  defaults: MountDefaults = [],
) {
  const base = Array.isArray(defaults)
    ? { errors: defaults }
    : (defaults as Exclude<MountDefaults, readonly number[]>);
  return <const T extends RouteTarget, B extends ZodType | undefined = undefined>(
    target: T,
    opts: RouteOpts<B>,
    handler: (c: ValidCtx<E, T, B>) => unknown,
  ) => {
    const [rawMethod, path, id] = target.split(" ") as [Uppercase<Method>, string, string];
    const spec = { ...base, ...opts };
    const status = (spec.status ?? 200) as ContentfulStatusCode;
    route.openapi(
      defineRoute({ method: rawMethod.toLowerCase() as Method, path, id, tag, ...spec }),
      (async (c: Context<E>) => {
        const res = await handler(c as never);
        if (res instanceof Response) return res;
        return c.json(res === undefined && spec.ok === true ? { ok: true } : res, status);
      }) as never,
    );
  };
}

const binary = { schema: { type: "string", format: "binary" } } as const;
export const error = json(ErrorSchema, "Error");
export const success = json(OKSchema, "Success");
export const activeRunConflict = {
  ...json(ErrorSchema.extend({ runId: ErrorSchema.shape.error.optional() }), "Resource is busy"),
  headers: { "x-agent-run-id": { schema: { type: "string" } } },
} as const;
export const safeEntryConflict = json(
  ErrorSchema.extend({ safeEntryId: ErrorSchema.shape.error.optional() }),
  "Invalid cut point",
);
export const download = {
  description: "File bytes or a zip archive",
  headers: { "content-disposition": { schema: { type: "string" } } },
  content: { "application/octet-stream": binary, "application/zip": binary },
} as const;
export const image = {
  description: "Binary image",
  content: { "image/png": binary, "image/jpeg": binary, "image/webp": binary },
} as const;
