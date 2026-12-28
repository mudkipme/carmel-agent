# Carmel Agent

Carmel Agent is a self-hosted, multi-user web app for running AI agents. You bring your own model provider keys, and Carmel Agent gives you a chat interface where agents can read and write files, run shell commands in a container, browse the web, search your knowledge, and load your own skills.

It runs on your machine or your server. Agents contact the model providers, websites, and remote MCP servers you configure or permit.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/screenshots/overview-dark.webp" />
  <source media="(prefers-color-scheme: light)" srcset="docs/public/screenshots/overview-light.webp" />
  <img alt="A conversation with a coding agent that fixed a bug, with the diff of the changed file open beside it" src="docs/public/screenshots/overview-light.webp" />
</picture>

## What You Get

- **Chat that keeps working.** Sessions persist and runs continue on the server; reopening a session reconnects to a run in progress.
- **Answers with the work tucked away.** Thinking, tool calls, and intermediate commentary fold under “Show work,” keeping final answers and errors visible.
- **Agents you shape.** Each agent has its own appearance, workspace, system prompt, prompt templates, default model, thinking level, and permissions for read, write, edit, bash, and network.
- **Sandboxed shell.** Bash runs in a container with CPU, memory, PID, mount, and network limits — not on your host shell.
- **Shared environments.** A runner with its workspace, mounts, browser, and secrets forms an environment that several agents can share. Each agent keeps its own working folder and can reach the others', so specialist agents can work on one project.
- **A terminal in the browser.** Open an interactive shell into an environment's container with the same environment its commands get; reloads reattach to the running shell.
- **A workspace beside the conversation.** Files, Changes, Terminal, and Browser share a resizable pane, with Markdown previews and source editing, Mermaid diagrams, remembered layout, and a single-pane view on narrow windows.
- **A shared live browser.** Watch the agent browse, take control to sign in, then resume it in the same browser; the profile belongs to the agent.
- **Files in the browser.** Browse, edit, upload, download, move, copy, and delete workspace files under the agent's permissions.
- **Secrets and credentials.** Encrypted environment secrets for sandboxes and MCP connections, redacted from tool output, plus private forms for questions or session credentials that can be promoted later. See [Questions and session credentials](docs/guide/questions-and-credentials.md).
- **Tools and MCP.** Connect remote HTTP or sandboxed stdio MCP servers with allowlists and credentials; codemode lets agents script their permitted tools in a sandboxed JavaScript worker. See [MCP tools](docs/guide/mcp.md) and [Codemode](docs/guide/codemode.md).
- **Private IM integrations.** Connect Telegram or Feishu/Lark, including QR setup, and receive private alerts from scheduled tasks. See [IM integrations](docs/guide/messaging-apps.md).
- **Skills and knowledge.** Skills in `.agents/skills` appear as slash commands, and agents can search and cite Markdown folders with keyword, semantic, or hybrid retrieval. See [Knowledge](docs/guide/knowledge.md).
- **Tasks and schedules.** Queue work with discussion, live updates, and review, or schedule reminders and recurring runs from chat. See [Tasks](docs/guide/tasks.md) and [scheduled tasks](docs/guide/schedules.md).
- **Agents, Home, and memory.** Each agent has a private Home conversation with fresh context and paged history; Home memory keeps private notes, recalls relevant topics, and supports opt-in learning and forgetting. See [Home memory](docs/guide/home-and-memory.md).
- **Subtasks and collaboration.** Tasks can delegate read-only analysis or web research, and agents can consult or delegate to permitted peers. See [Agent collaboration](docs/guide/collaboration.md).
- **Conversation control.** Fork, edit, truncate, pin, attach images, reference files, folders, conversations, or agents with `@`, and search across sessions.
- **Multi-user with SSO.** Admins manage accounts and provider credentials; everyone gets private sessions, can share agents and model entries, and can sign in through Pocket ID or any OpenID Connect provider.
- **Your providers and API.** Anthropic, OpenAI, other Pi providers, OpenAI-compatible endpoints, and Ollama; create API keys for the OpenAI-compatible `/api/v1` endpoint or [scoped agent integrations](docs/reference/http-api.md#integration-keys). See [the API details](docs/reference/openai-api.md).
- **Bring your history.** Import Open WebUI JSON chat exports into an agent.

## Requirements

- A Linux host (other hosts work if they can run the container images and expose a container socket).
- Rootless Podman (recommended), or rootful Podman/Docker without user namespace remapping. Rootless Docker and Docker with `userns-remap` are unsupported.
- Compose (`podman compose` or `docker compose`).

The container socket is only needed for the bash sandbox. Without it, Carmel Agent still runs — chat, files, and network tools all work, and bash commands return a "sandbox unavailable" error.

## Desktop App

The desktop app for Linux, macOS, and Windows runs a local server and connects to remote ones. For bash, the browser, and Knowledge, it sets up Podman, Apple Container, or WSL Containers. Download an installer from [Releases](https://github.com/mudkipme/carmel-agent/releases) and see [Desktop app](docs/guide/desktop-app.md).

## Quick Start

Download the Compose file. The server uses `ghcr.io/mudkipme/carmel-agent:latest`; agent commands use `ghcr.io/mudkipme/carmel-agent-runner:latest`.

```sh
mkdir carmel-agent
cd carmel-agent
curl -fsSLO https://raw.githubusercontent.com/mudkipme/carmel-agent/main/compose.yaml
systemctl --user enable --now podman.socket
```

Create the configuration once, as your normal non-root user:

```sh
umask 077
printf 'CARMEL_HOST_UID=%s\nCARMEL_HOST_GID=%s\nCARMEL_SECRET_KEY=%s\n' \
  "$(id -u)" "$(id -g)" "$(openssl rand -hex 32)" > .env
mkdir -p data
```

Keep `.env` and its secret key with your backups. Replacing the key makes existing encrypted credentials unreadable. Compose refuses to start without it.

Pull and start Carmel Agent:

```sh
podman compose pull
podman pull ghcr.io/mudkipme/carmel-agent-runner:latest
podman compose up -d
```

Open `http://localhost:8797` and create your administrator account on the welcome screen. That first account is created in the browser — no CLI step needed.

Using rootful Docker instead? Skip enabling the Podman socket, add these settings to `.env`, and use `docker compose` / `docker pull` for the commands above:

```sh
printf 'CARMEL_USERNS_MODE=host\nCARMEL_RUNTIME_SOCKET=/var/run/docker.sock\nCARMEL_SOCKET_GID=%s\n' \
  "$(stat -c %g /var/run/docker.sock)" >> .env
```

Keep these variables in your shell or Compose `.env`. The server and runners use your host UID/GID so workspace and home files retain your ownership. See the [upgrade notes](docs/self-hosting/backups-and-upgrades.md#upgrading) for existing installations.

For HTTPS, backups, reverse proxies, release pinning, and building custom images, see [Self-hosting](docs/self-hosting/installation.md). Published images support Linux on amd64 and arm64.

## First Steps After Login

1. Go to **Settings → Providers** and add a provider: an API key, an OAuth login, or an Ollama base URL. (Admins only — provider credentials belong to the instance, not to one person.)
2. In **Settings → Models**, add the models you want to use from that provider.
3. Open the default agent, or create a new one: give it a workspace, a system prompt, a default model, and its permissions.
4. Start a session.

New agents start with file read, write, and edit enabled; bash and network are off until you turn them on. Turning on bash requires the runner image and a reachable container socket.

Each agent has a **Knowledge** page for searchable Markdown sources, and **Memory** in Home keeps private notes. See [Knowledge](docs/guide/knowledge.md) and [Home memory](docs/guide/home-and-memory.md).

## Users And Sharing

Carmel Agent is multi-user, and sharing is opt-in rather than automatic. Accounts are either administrator or user; admins manage users and provider credentials. Provider configs and their secrets are instance-level and never sent back to a browser. Model entries and agents belong to their creator and can be shared, while sessions always stay private — so one operator can hold the API keys and publish useful agents without exposing credentials or reading anyone's conversations.

## Import From Open WebUI

Select the agent you want the chats to land in, open the import dialog from the sidebar, and pick an Open WebUI JSON export. Conversations arrive using that agent's default model and thinking level. Details and supported export shapes: [Import from Open WebUI](docs/guide/import-open-webui.md).

## Documentation

The full documentation lives in [`docs/`](docs/) and builds into a static site with `pnpm docs:dev` or `pnpm docs:build`.

- **Guide** — [Desktop app](docs/guide/desktop-app.md), [quick start](docs/guide/quick-start.md), [core concepts](docs/guide/concepts.md), [chat](docs/guide/chat.md), [agents](docs/guide/agents.md), [workspace, terminal, and browser](docs/guide/workspace.md), [Home and memory](docs/guide/home-and-memory.md), [Knowledge](docs/guide/knowledge.md), [Tasks](docs/guide/tasks.md), [Schedules](docs/guide/schedules.md), [collaboration](docs/guide/collaboration.md), [questions and credentials](docs/guide/questions-and-credentials.md), [messaging apps](docs/guide/messaging-apps.md), [skills and templates](docs/guide/skills-and-templates.md), [MCP](docs/guide/mcp.md), and [Codemode](docs/guide/codemode.md).
- **Self-hosting** — [Installation](docs/self-hosting/installation.md), [production setup](docs/self-hosting/production.md), [users and sign-in](docs/self-hosting/users-and-sign-in.md), [providers and models](docs/self-hosting/providers-and-models.md), [sandbox and runner](docs/self-hosting/sandbox.md), and [backups and upgrades](docs/self-hosting/backups-and-upgrades.md).
- **Reference** — [Environment variables](docs/reference/environment-variables.md), [built-in tools](docs/reference/tools.md), [OpenAI-compatible API](docs/reference/openai-api.md), [HTTP API](docs/reference/http-api.md), and the [security model](docs/reference/security.md).
- **Development** — [Contributing](docs/development/index.md), [architecture](docs/development/architecture.md), and [session storage](docs/development/session-storage.md).

## Development

Requirements: Node.js 24 and pnpm 11.

```sh
pnpm install
pnpm dev
```

The API listens on `http://localhost:8797` and the Vite client on `http://localhost:5173`. Open the client and create your admin account on the welcome screen.

Useful scripts:

```sh
pnpm dev          # run API and client together
pnpm dev:server   # run only the API
pnpm dev:client   # run only the Vite client
pnpm build        # type-check and build all packages
pnpm format       # format files with oxfmt
pnpm format:check # check formatting without writing files
pnpm lint         # run oxlint
pnpm test         # run server, client, and desktop tests
pnpm test:browser # browser regressions (requires agent-browser and its Chromium)
pnpm check        # check formatting, lint, migrations, tests, and build
pnpm dev:desktop  # run the desktop app
pnpm serve        # run the API without watching, serving the built client
pnpm docs:dev     # preview the documentation site
```

If the API runs somewhere other than `http://localhost:8797`, set `CARMEL_SERVER_URL` before `pnpm dev:client`. For LAN hostnames, set `CARMEL_DEV_HOSTS=host1,host2` so the Vite dev server allows them.

For sandboxed bash in development, pull the published runner image and make sure your container socket is reachable. To use a local build, set `CARMEL_BASH_IMAGE=localhost/carmel-agent-runner:latest` after building `Dockerfile.runner`.

Browser regressions use the `agent-browser` CLI (`npm install -g agent-browser@0.45.0`, then `agent-browser install --with-deps`). Set `AGENT_BROWSER_BIN` if the executable is outside your PATH. The suite builds the client and starts a fixture server on an ephemeral loopback port with an in-memory database, temporary data directory, and no schedulers or container socket. It does not use the running app or real provider credentials.

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and test guidance, and [SECURITY.md](SECURITY.md) for private vulnerability reporting.

## Project Layout

- `packages/server` — Hono API, SQLite/Drizzle metadata, Pi Durable session storage, auth, agent runtime, sandbox, file APIs.
- `packages/client` — Vite + React UI for chat, files, settings, sessions, and agent management.
- `packages/desktop` — Electrobun desktop app that manages local servers and connects to remote ones.
- `packages/shared` — TypeScript types shared by client and server.
- `docs` — the documentation site (VitePress).
- `Dockerfile` — web/API server image.
- `Dockerfile.runner` — bash sandbox image.
- `compose.yaml` — Compose deployment (written for rootless Podman).
- `data/` — runtime state: SQLite databases, agent workspaces, sandbox scratch space.

## License

Released under the [MIT License](LICENSE).
