# HTTP API

The web client talks to the server over a JSON HTTP API under `/api`. The same API is available to your own scripts.

::: tip Looking for model access?
To call your configured models from other tools, use the [OpenAI-compatible API](/reference/openai-api) with an API key instead.
:::

## OpenAPI description

Every HTTP route is declared with its request and response schemas, and the full contract is generated into [`packages/shared/openapi.yaml`](https://github.com/mudkipme/carmel-agent/blob/main/packages/shared/openapi.yaml). Use it to explore the API or generate a client.

## Authentication

The web client routes authenticate with the session cookie set at sign-in, for password and single sign-on logins alike. Requests that change data must come from the server's own origin or one listed in `CARMEL_ALLOWED_ORIGINS`. Repeated failed logins for the same username and source are rate limited.

## Integration keys

Create a dedicated key in **Settings → API Keys**. Pick the scopes and agents
the client needs. Existing keys and requests that omit `access` retain only
`models:use`. Select that scope for the [OpenAI-compatible API](/reference/openai-api).
The integration endpoints require `Authorization: Bearer carmel-…`. They check both
the key's agent list and its owner's current access. Revoking the key prevents new requests.

| Scope            | Routes relative to `/api/integrations`                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents:read`    | `GET /agents` returns allowed agents, conversation modes and scopes. `GET /agents/{agentId}/chat-options` lists visible models and effort defaults.           |
| `sessions:read`  | `GET /agents/{agentId}/sessions`, `GET /agents/{agentId}/sessions/{id}`, `GET /agents/{agentId}/sessions/{id}/events` and `GET /agents/{agentId}/home/events` |
| `agents:run`     | `POST /agents/{agentId}/runs`, `POST /agents/{agentId}/sessions/{id}/abort`, `POST /agents/{agentId}/home/messages` and `POST /agents/{agentId}/home/abort`   |
| `knowledge:read` | `POST /agents/{agentId}/knowledge/search` and `POST /agents/{agentId}/knowledge/read`                                                                         |
| `tasks:read`     | `GET /agents/{agentId}/tasks` lists the key owner's tasks.                                                                                                    |
| `tasks:write`    | `POST /agents/{agentId}/tasks` creates a task. Queuing work and `POST /agents/{agentId}/tasks/{id}/updates` also require `agents:run`.                        |

Chat access includes the owner's Home conversation, including messages from connected
channels, for each selected agent with Home enabled. The sessions list contains
ordinary chats only. Archived, scheduled and task sessions are excluded. A run uses the agent's
tools, workspace, secrets and permissions. Grant run access only to trusted apps.

Send JSON such as `{"text":"Summarize the current project","timezone":"Asia/Tokyo"}`
to the runs endpoint. The response includes `sessionId` and `runId`. Include the
session ID in the next request to continue. Omit `modelRefId` and `thinkingLevel` to use
the current conversation settings or the agent defaults for a new conversation.
The chat options response supplies `defaultModelRefId` and each model's
`thinkingLevels` and `defaultThinkingLevel`. Explicit selections are saved on the conversation when the run finishes.

For agents with `conversationMode: "home"`, send the same fields without
`sessionId` to `home/messages` with a unique `requestId` for each message.
The response contains the queued Home event ID. Reading `home/events` leaves a
missing Home empty until the first message. Home snapshots include the number
of queued inputs. Reconnect while inputs remain queued. `home/abort` stops
the active reply and preserves queued messages.

The events endpoint streams JSON in SSE data frames. Start with `view`, a snapshot
of recent text messages and run status. Replace the draft with each `partial` string,
append each committed `message` and clear the draft. A final `view` replaces local
state. Close the stream when `busy` is false. Reconnecting returns a fresh snapshot.
When `waiting` is true, open the session in Carmel to respond. Tool output and
thinking blocks are omitted.

## WebSockets

Three endpoints are WebSockets rather than HTTP routes, so they are not in the OpenAPI document. All of them authenticate with the session cookie and check the request `Origin`.

| Path            | Purpose                                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| `/api/updates`  | One shared connection per browser for live run events and state-change notifications. Heartbeat every 15 seconds. |
| `/api/terminal` | The [web terminal](/guide/workspace#web-terminal).                                                                |
| `/api/browser`  | The [shared browser](/guide/workspace#shared-browser) view and control.                                           |

State notifications only name the topics that changed; clients reload the affected resources over HTTP.

## Tasks

Task endpoints keep their original `/issues` paths for compatibility, while task pages in the web client live at `/agents/:agentId/tasks`. (The `/api/agents/:agentId/tasks` endpoints manage schedules.)

| Endpoint                                               | Purpose                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------ |
| `POST /api/agents/:agentId/issues`                     | Create a task. `queue: true` also queues it.                 |
| `POST /api/agents/:agentId/issues/:issueId/runs`       | Queue instructions. `fresh: true` starts a new conversation. |
| `POST /api/agents/:agentId/issues/:issueId/updates`    | Steer a running task.                                        |
| `DELETE /api/agents/:agentId/issues/:issueId/queue`    | Remove queued work.                                          |
| `POST /api/agents/:agentId/issues/:issueId/queue/move` | Reorder with `direction: "up" \| "down"`.                    |

## Stability

The HTTP API is shaped by the web client's needs and deployed with it. It may change between releases; check the OpenAPI document for the version you run.
