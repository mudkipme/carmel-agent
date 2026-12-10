import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { AgentMcpServer } from "@carmel-agent/shared";
import type { ToolNamespace } from "@earendil-works/pi-durable";
import {
  McpClient,
  StreamableHttpTransport,
  mcpNamespace,
  isMcpInputSchemaDeclarable,
  mcpServerSummary,
  normalizeMcpInputSchema,
  toMcpModelContent,
  type McpTransport,
} from "@earendil-works/pi-mcp";
import type { agents } from "../db/schema.ts";
import type { JsonValue, ToolRegistration } from "../effectors/pi-durable/index.ts";
import { errorMessage } from "../errors.ts";
import { readEnvironmentSecretEnv } from "../services/environment-secrets.ts";
import { sandboxEnv } from "./sandbox/bash-operations.ts";
import {
  openSandboxJsonLines,
  toContainerWorkdir,
  type EnvironmentRecord,
} from "./sandbox/container-manager.ts";
import { SandboxMcpTransport, sandboxMcpCommand } from "./sandbox/mcp-transport.ts";
import { redactText, redactValue, type SecretEntry } from "./sandbox/redaction.ts";

export type McpNamespace = { extension: string; namespace: ToolNamespace; tools: string[] };
export type McpToolConnectionOptions = {
  signal?: AbortSignal;
  secrets?: SecretEntry[];
  createTransport?: (server: AgentMcpServer, signal: AbortSignal) => McpTransport;
};

export function mcpToolName(serverId: string, toolName: string) {
  const hash = createHash("sha256")
    .update(JSON.stringify([serverId, toolName]))
    .digest("hex")
    .slice(0, 12);
  return `mcp_${serverId}_${toolName}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 51) + `_${hash}`;
}

export function expandMcpSecrets(value: string, secrets: readonly SecretEntry[]) {
  const values = new Map(secrets.map((s) => [s.name, s.value]));
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const secret = values.get(name);
    if (secret === undefined) throw new Error(`Missing environment secret: ${name}.`);
    return secret;
  });
}

export class AgentMcpTools {
  readonly tools: ToolRegistration[] = [];
  readonly discoveredTools: Array<{ name: string; label: string }> = [];
  readonly namespaces: McpNamespace[] = [];
  private readonly clients: McpClient[] = [];
  private readonly pendingCloses: Promise<void>[] = [];
  private closing?: Promise<void>;
  private closed = false;

  constructor(
    private readonly agent: typeof agents.$inferSelect,
    private readonly environment: EnvironmentRecord,
    private readonly cwd: string,
    private readonly sessionId?: string,
  ) {}

  async connect(options: McpToolConnectionOptions = {}) {
    if (this.closed) throw new Error("MCP connections are closed.");
    const secrets =
      options.secrets ?? readEnvironmentSecretEnv(this.environment.id, this.sessionId);
    const toolSecrets = this.sessionId && !options.secrets ? [] : secrets;
    for (const server of this.agent.mcpServers ?? []) {
      if (!server.enabled || server.tools?.length === 0) continue;
      if (
        (server.transport === "http" && !this.agent.permissions.network) ||
        (server.transport === "stdio" && !this.agent.permissions.bash)
      )
        continue;
      const signal = AbortSignal.any([
        ...(options.signal ? [options.signal] : []),
        AbortSignal.timeout(server.timeoutMs),
      ]);
      signal.throwIfAborted();
      const client = new McpClient({
        name: "carmel-agent",
        version: "0.1.0",
        requestTimeoutMs: server.timeoutMs,
        roots: [
          {
            uri: pathToFileURL(
              server.transport === "stdio"
                ? toContainerWorkdir(this.environment, this.cwd)
                : this.cwd,
            ).href,
            name: "workspace",
          },
        ],
      });
      this.clients.push(client);
      const onAbort = () => void this.pendingCloses.push(client.close());
      signal.addEventListener("abort", onAbort, { once: true });
      let cancelConnect: (() => void) | undefined;
      try {
        const transport =
          options.createTransport?.(server, signal) ??
          this.createTransport(server, secrets, signal);
        const cancelled = new Promise<never>((_, reject) => {
          cancelConnect = () => reject(signal.reason);
          signal.addEventListener("abort", cancelConnect, { once: true });
        });
        await Promise.race([client.connect(transport), cancelled]);
        signal.throwIfAborted();
        const defs = (await client.listTools({ signal })).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        this.discoveredTools.push(
          ...defs.map((t) => ({ name: t.name, label: redactText(t.title ?? t.name, secrets) })),
        );
        const names = new Set(defs.map((t) => t.name));
        for (const selected of server.tools ?? [])
          if (!names.has(selected)) throw new Error(`MCP tool '${selected}' is unavailable.`);

        const instructions = client.instructions && redactText(client.instructions, secrets);
        const namespace: McpNamespace = {
          extension: `carmel.mcp.${server.id}`,
          namespace: {
            name: mcpNamespace(server.id),
            description: mcpServerSummary(undefined, instructions) || `MCP server ${server.id}`,
            ...(instructions ? { instructions } : {}),
          },
          tools: [],
        };
        this.namespaces.push(namespace);
        for (const def of defs) {
          if (server.tools && !server.tools.includes(def.name)) continue;
          const tool: ToolRegistration = {
            name: mcpToolName(server.id, def.name),
            description: redactText(
              `MCP server ${server.id}: ${def.description ?? def.name}`,
              secrets,
            ),
            parameters: normalizeMcpInputSchema(def.inputSchema) as ToolRegistration["parameters"],
            ...(isMcpInputSchemaDeclarable(def.inputSchema) ? {} : { callers: ["tools"] as const }),
            structuredOutputSchema: def.outputSchema as ToolRegistration["structuredOutputSchema"],
            async execute(params, api, context) {
              try {
                const res = await client.callTool(def.name, params as Record<string, unknown>, {
                  signal: context.abortSignal,
                  timeoutMs: server.timeoutMs,
                  onProgress: (p) =>
                    api.output(redactText(p.message ?? `Progress: ${p.progress}`, toolSecrets)),
                });
                const sc =
                  res.structuredContent === undefined
                    ? undefined
                    : (redactValue(res.structuredContent, toolSecrets) as JsonValue);
                return {
                  output: (await toMcpModelContent(server.id, res)).map((p) =>
                    p.type === "text" ? { ...p, text: redactText(p.text, toolSecrets) } : p,
                  ),
                  details: {
                    serverId: server.id,
                    toolName: def.name,
                    ...(sc === undefined ? {} : { structuredContent: sc }),
                  },
                  ...(def.outputSchema && sc !== undefined ? { structuredOutput: sc } : {}),
                  isError: res.isError === true,
                };
              } catch (error) {
                throw new Error(
                  redactText(`MCP ${server.id}/${def.name}: ${errorMessage(error)}`, toolSecrets),
                );
              }
            },
          };
          this.tools.push(tool);
          namespace.tools.push(tool.name);
        }
      } catch (error) {
        await this.close();
        throw new Error(redactText(`MCP server '${server.id}': ${errorMessage(error)}`, secrets));
      } finally {
        signal.removeEventListener("abort", onAbort);
        if (cancelConnect) signal.removeEventListener("abort", cancelConnect);
      }
    }
  }

  private createTransport(
    server: AgentMcpServer,
    secrets: SecretEntry[],
    signal: AbortSignal,
  ): McpTransport {
    const expand = (vals: Record<string, string>) =>
      Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, expandMcpSecrets(v, secrets)]));
    if (server.transport === "http")
      return new StreamableHttpTransport({ url: server.url, headers: expand(server.headers) });
    return new SandboxMcpTransport((handlers) =>
      openSandboxJsonLines(
        this.environment,
        {
          cmd: sandboxMcpCommand(
            server.command,
            server.args.map((a) => expandMcpSecrets(a, secrets)),
          ),
          workingDir: toContainerWorkdir(this.environment, this.cwd),
          env: sandboxEnv(expand(server.env), secrets),
        },
        { ...handlers, signal },
      ),
    );
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    return (this.closing = Promise.allSettled([
      ...this.pendingCloses,
      ...this.clients.map((c) => c.close()),
    ]).then(() => {}));
  }
}
