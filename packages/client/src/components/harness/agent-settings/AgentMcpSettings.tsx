import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import {
  agentMcpServerSchema,
  type AgentMcpServer,
  type AgentPermissions,
} from "@carmel-agent/shared";
import { ActionBtn } from "@/components/chat/ui-kit";
import { FieldList } from "@/components/harness/settings/FieldList";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";

const emptyDraft = {
  editing: null as string | null,
  id: "",
  transport: "http" as "http" | "stdio",
  url: "",
  command: "",
  args: "",
  values: "{}",
  tools: "",
  allTools: true,
  timeoutSeconds: "60",
  error: null as string | null,
};

export function AgentMcpSettings({
  agentId,
  servers,
  permissions,
  onChange,
}: {
  agentId: string;
  servers: AgentMcpServer[];
  permissions: AgentPermissions;
  onChange: (servers: AgentMcpServer[]) => void;
}) {
  const { i18n } = useLingui();
  const [draft, setDraft] = useState(emptyDraft);
  const patch = (next: Partial<typeof emptyDraft>) => setDraft((cur) => ({ ...cur, ...next }));
  const [testing, setTesting] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, { message: string; error: boolean }>>({});
  const reset = () => setDraft(emptyDraft);

  const edit = (s: AgentMcpServer) =>
    setDraft({
      editing: s.id,
      id: s.id,
      transport: s.transport,
      url: s.transport === "http" ? s.url : "",
      command: s.transport === "stdio" ? s.command : "",
      args: s.transport === "stdio" ? s.args.join("\n") : "",
      values: JSON.stringify(s.transport === "http" ? s.headers : s.env, null, 2),
      tools: s.tools?.join("\n") ?? "",
      allTools: s.tools === undefined,
      timeoutSeconds: String(s.timeoutMs / 1000),
      error: null,
    });

  const save = () => {
    try {
      const timeout = Number(draft.timeoutSeconds);
      if (!draft.timeoutSeconds.trim() || !Number.isFinite(timeout) || timeout <= 0)
        throw new Error(i18n._("Request timeout must be a positive number of seconds."));
      const server = agentMcpServerSchema.parse({
        id: draft.id.trim(),
        transport: draft.transport,
        timeoutMs: Math.round(timeout * 1000),
        enabled: servers.find((e) => e.id === draft.editing)?.enabled ?? true,
        tools: draft.allTools
          ? undefined
          : draft.tools
              .split("\n")
              .map((n) => n.trim())
              .filter(Boolean),
        ...(draft.transport === "http"
          ? { url: draft.url.trim(), headers: JSON.parse(draft.values) }
          : {
              command: draft.command.trim(),
              args: draft.args.split("\n").filter(Boolean),
              env: JSON.parse(draft.values),
            }),
      });
      if (servers.some((e) => e.id === server.id && e.id !== draft.editing))
        throw new Error(i18n._("Choose a unique server ID."));
      onChange(
        draft.editing
          ? servers.map((e) => (e.id === draft.editing ? server : e))
          : [...servers, server],
      );
      reset();
    } catch (err) {
      patch({ error: errorMessage(err, i18n._("Check the server configuration.")) });
    }
  };

  const test = async (server: AgentMcpServer) => {
    setTesting(server.id);
    try {
      const res = await api.testAgentMcpServer(agentId, server);
      setResults((cur) => ({
        ...cur,
        [server.id]: {
          error: false,
          message: i18n._("{length} tools available{value}", {
            length: res.tools.length,
            value: res.tools.length ? `: ${res.tools.map((t) => t.name).join(", ")}` : ".",
          }),
        },
      }));
    } catch (err) {
      setResults((cur) => ({
        ...cur,
        [server.id]: { error: true, message: errorMessage(err, i18n._("Connection failed.")) },
      }));
    } finally {
      setTesting(null);
    }
  };

  const isHttp = draft.transport === "http";
  return (
    <section className="flex min-w-0 flex-col gap-4">
      {servers.map((server) => {
        const target =
          server.transport === "http" ? server.url : [server.command, ...server.args].join(" ");
        const result = results[server.id];
        return (
          <FieldSet key={server.id} className="min-w-0 rounded-md border p-3">
            <FieldLegend>{server.id}</FieldLegend>
            <FieldDescription className="truncate" title={target}>
              {target}
            </FieldDescription>
            <FieldGroup>
              <Field orientation="horizontal">
                <Switch
                  id={`mcp-enabled-${server.id}`}
                  checked={server.enabled}
                  onCheckedChange={(enabled) =>
                    onChange(servers.map((e) => (e.id === server.id ? { ...e, enabled } : e)))
                  }
                />
                <FieldLabel htmlFor={`mcp-enabled-${server.id}`}>
                  <Trans>Enabled</Trans>
                </FieldLabel>
              </Field>
              <div className="flex flex-wrap gap-2">
                <ActionBtn
                  variant="outline"
                  label={<Trans>Edit</Trans>}
                  onClick={() => edit(server)}
                />
                <ActionBtn
                  variant="outline"
                  disabled={testing !== null}
                  label={
                    testing === server.id ? i18n._("Connecting...") : i18n._("Test connection")
                  }
                  onClick={() => void test(server)}
                />
                <ActionBtn
                  icon={Trash2Icon}
                  label={<Trans>Remove</Trans>}
                  onClick={() => {
                    onChange(servers.filter((e) => e.id !== server.id));
                    if (draft.editing === server.id) reset();
                  }}
                />
              </div>
              {result ? (
                <Field data-invalid={result.error}>
                  {result.error ? (
                    <FieldError>{result.message}</FieldError>
                  ) : (
                    <FieldDescription>{result.message}</FieldDescription>
                  )}
                </Field>
              ) : null}
            </FieldGroup>
          </FieldSet>
        );
      })}
      <FieldSet className="rounded-md border p-3">
        <FieldLegend>
          {draft.editing
            ? i18n._("Edit {editing}", { editing: draft.editing })
            : i18n._("Add server")}
        </FieldLegend>
        <FieldGroup>
          <FieldList
            bare
            state={[draft, patch]}
            fields={[
              {
                id: "mcp-id",
                name: "id",
                label: <Trans>Server ID</Trans>,
                placeholder: "github",
                desc: <Trans>Up to 32 letters, numbers, underscores, or hyphens.</Trans>,
              },
              {
                as: "select",
                id: "mcp-transport",
                name: "transport",
                label: <Trans>Connection</Trans>,
                options: [
                  { value: "http", label: <Trans>Remote HTTP</Trans> },
                  { value: "stdio", label: <Trans>Sandbox stdio</Trans> },
                ],
                onChange: ((v: string) =>
                  patch({ transport: v as "http" | "stdio", values: "{}" })) as (v: never) => void,
                desc: (
                  <>
                    {isHttp
                      ? i18n._("Requires network permission.")
                      : i18n._(
                          "Runs inside the agent sandbox and requires bash permission. The command must be installed in the runner.",
                        )}
                    {!permissions[isHttp ? "network" : "bash"]
                      ? " Enable and save that permission before connecting."
                      : ""}
                  </>
                ),
              },
              isHttp && {
                id: "mcp-url",
                name: "url",
                label: <Trans>Server URL</Trans>,
                placeholder: "https://example.com/mcp",
              },
              !isHttp && {
                id: "mcp-command",
                name: "command",
                label: <Trans>Command</Trans>,
                placeholder: "npx",
              },
              !isHttp && {
                as: "textarea",
                id: "mcp-args",
                name: "args",
                label: <Trans>Arguments</Trans>,
                placeholder: "-y\n@modelcontextprotocol/server-filesystem\n/workspace",
                desc: (
                  <Trans>
                    One argument per line. Arguments are passed directly without shell expansion.
                  </Trans>
                ),
              },
              {
                as: "textarea",
                id: "mcp-values",
                name: "values",
                label: isHttp ? i18n._("HTTP headers") : i18n._("Environment variables"),
                desc: i18n._(
                  "Enter a JSON object of string values. Use $'{'SECRET_NAME'}' to reference an agent secret.",
                ),
              },
              {
                as: "switch",
                id: "mcp-all-tools",
                name: "allTools",
                label: <Trans>Expose all tools</Trans>,
              },
              !draft.allTools && {
                as: "textarea",
                id: "mcp-tools",
                name: "tools",
                label: <Trans>Allowed tools</Trans>,
                desc: (
                  <Trans>One original tool name per line. An empty list exposes no tools.</Trans>
                ),
              },
              {
                id: "mcp-timeout",
                name: "timeoutSeconds",
                label: <Trans>Request timeout (seconds)</Trans>,
                type: "number",
                min: 1,
                max: 300,
              },
            ]}
          />
          {draft.error ? (
            <Field data-invalid>
              <FieldError>{draft.error}</FieldError>
            </Field>
          ) : null}
          <div className="flex gap-2">
            <ActionBtn
              variant="secondary"
              size="default"
              icon={PlusIcon}
              label={draft.editing ? i18n._("Update server") : i18n._("Add server")}
              onClick={save}
            />
            {draft.editing ? (
              <ActionBtn size="default" label={<Trans>Cancel</Trans>} onClick={reset} />
            ) : null}
          </div>
        </FieldGroup>
      </FieldSet>
    </section>
  );
}
