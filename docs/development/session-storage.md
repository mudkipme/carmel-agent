# Session storage

How Carmel Agent stores conversations and recovers runs with Pi Durable. This page is for contributors; for backups, see [Backups and upgrades](/self-hosting/backups-and-upgrades).

Carmel Agent uses Pi 1.12.0 and `@earendil-works/pi-durable` for execution and conversation storage. Pi Durable's native Node SQLite backend replaces `pi-session-backend-sqlite-node` and the harness formerly shipped inside `pi-agent-core`. Carmel Agent's metadata, authentication, issues, and schedules remain in the existing Drizzle database.

[Questions and session credentials](/guide/questions-and-credentials) use native run termination and idempotent submissions, with request lifecycle and encrypted credential storage owned by Carmel Agent.

## Storage and backups

`CARMEL_PI_SESSION_DIR` selects the native storage directory, defaulting to `data/pi-sessions.sqlite.durable/`. It contains one SQLite file per Carmel Agent session, named with a hash of the session ID. Separate native sessions keep tool registries, credentials, checkpoints, and entry lookups scoped to a single Carmel Agent conversation.

Back up the metadata database and the whole session directory with the server stopped. The runtime opens Durable storage directly; historical importers and metadata migrations have been retired after verification of the deployed data. Retired database files can be kept separately as archives, but the app never reads them.

Saved message and image-link IDs remain addressable through a session-scoped Durable entry index. New entries use native `durable:<id>` identifiers. The active conversation document stores the selected branch independently of public message IDs.

Forks and edits use append-only conversation branches. A non-truncating edit creates fresh IDs for the rewritten suffix and retains the original branch. Cross-session forks use a consistent SQLite snapshot, including WAL contents, and require all Durable work to be idle so executable checkpoints cannot be copied into another session.

## Message references

The chat composer accepts files through the attachment picker, drag and drop, or paste. Images use native image input. Other files are uploaded unchanged to `uploads/<unique-id>/<filename>` inside the agent's workspace, then inserted into the draft as workspace paths. Each upload gets its own directory so repeated filenames cannot overwrite workspace files. Uploading workspace files requires the agent's read and write permissions and also works with text-only models. A message can include up to ten attachments and references; each uploaded file is limited to 20 MiB. Removing a mention removes its reference but keeps the uploaded file in the workspace, where it can be managed through the file browser.

The prompt includes file paths, and the model uses filesystem tools to read their contents. Carmel Agent does not automatically extract or inline uploaded documents. Plain text, Markdown, and CSV are readable through the native read tool; PDF and Office files require an appropriate tool or converter. Saved references preserve paths rather than snapshots of file contents, so later reads see the file's current contents.

Type `@` in the composer or use its mention button to choose workspace files, folders, or another conversation. Folder entries open for browsing; “Mention folder” selects the current folder. File and folder mentions insert their paths inline at the cursor, leaving the caret after the path so typing can continue. Paths with spaces are quoted. Removing an inline mention also removes its attached reference. Conversation references appear as removable chips. Saved references have clickable links. Up to ten references can accompany a message, including one with no text.

The server validates file paths against the agent's readable workspace and conversation references against the sender's ownership. Files and folders pass their paths to the agent's filesystem tools. Conversation references read a recent page from the selected native Durable branch, excluding thinking, tools, and nested reference context. Excerpts have a 6,000-character limit per conversation and a 24,000-character combined limit; they do not copy a complete session or subscribe to future changes.

Durable's input `entry` stores a `carmel.referenced-input` with display text and structured reference metadata separately from model-facing source context. Reloads, edits, and forks preserve that snapshot. Retrying a referenced message resolves its selected sources again, checking current access and reading current history. No new metadata database or cross-session execution is involved.

## Recovery and observation

Pi owns generation checkpoints, tool intent, results, retry policy, compaction, steering submissions, and live progress. Carmel Agent watches the native conversation view and forwards `pi.live` operations through the shared protocol. Chord's immutable delta application restores streamed messages and tool progress without custom text, thinking, or nested-tool reducers. `ConversationTranscript` fills missing pages when a slow observer falls behind the native transcript window; committed entry IDs prevent duplicate messages and tool-budget counts.

After an unexpected process exit, requesting a run without new input resumes the selected conversation's checkpoint after installing current credentials and permitted tools. It does not rewind and resubmit the user message. A new prompt first settles pending work and then submits its new input. Read-only requests never start scheduling. A deliberate stop uses Durable's abort protocol and settles pending work rather than leaving it resumable.

Connection snapshots report pending Durable work separately from the current process's active run. After a restart, the chat offers Resume and Stop for that saved work. Stop also works without a live run ID or provider credentials. Retry and transcript edits remain guarded until the checkpoint settles.

Tools default to `replay: "unsafe"`. Pi records intent before executing them; after interruption it returns an error result instead of repeating a possible external effect. Guarded read/grep/find/ls and the built-in skill loader explicitly opt into safe replay. Native Durable Codemode is replay-safe: Pi journals delivered results and reattaches each nested call by its stable key. Completed effects are reused; interrupted nested calls follow their own replay policy. A failed unsafe call can be caught by the script, while an interrupted safe read may run again. Calls admitted by the old unsafe Codemode implementation retain that original policy and settle as interrupted.

## Native features adopted

- Native SQLite storage, conversations, checkpoints, replay policy, committed live documents, and queued submissions.
- Native read/write/edit/bash tools, including batched edits, bounded output, efficient text reads, diagnostics, and shell output spill files. Native image reads use the same guarded environment, with lazy `pi-images` processing in a worker for conversion and resizing to the selected model's limits.
- Tools register native `ToolRegistration` definitions and return native `ToolExecutionResult` values. Bash exposes retained output, truncation, spill path, and exit code to programs. Schema tools return their structured value even on an error when a value is present; scripts must check fields such as `exitCode`. Other failed calls reject with their diagnostics. Tools without explicit output schemas return text to Codemode scripts; MCP structured content remains in native result details unless the server declares an output schema. Image values exposed to scripts must be part of a declared structured output, which scripts can pass to `image()`.
- OpenRouter's per-key model lists are cached under a hash of the credential and configured endpoint. Shared legacy OpenRouter rows are ignored by model runtimes, and each OpenRouter configuration refreshes separately. Other providers retain their shared catalog cache.
- Native named prompt sections and atomic model/thinking/tool configuration. Already-named sessions skip title history reads; new titles use a bounded sample from native entry pages.
- Native skill catalog formatting.
- Native Durable Codemode, nested tool tasks, validated `// @options:` source headers, native tool discovery, and the bounded prompt catalog. Scripts can check `"name" in tools`, discover permitted tools with `searchTools()`/`describeTool()`, and show images with `image(block)`. Script options can lower Carmel Agent's output and deadline limits, but cannot raise them.
- Native threshold, background, and overflow compaction. Small model windows get scaled reserve/tail settings: Durable's `enabled` flag controls overflow recovery too, so the old threshold-only disable workaround is removed.
- Pi's `azure` provider identifier.

Pi 1.12.0 still has no Durable grep/find/ls implementations. Those three guarded Agent-loop tools retain a small bridge into native `ToolRegistration`; Carmel Agent's generic tool/result compatibility layers are gone.

Workspace authorization, container execution, credential selection, nested-call admission limits, and issue review/cron policy remain Carmel Agent responsibilities. Pi's host filesystem resource loaders bypass the guarded environment, so Carmel Agent retains guarded discovery. Prompt argument helpers are still not public exports (`parseCommandArgs` and `substituteArgs` live only in the package's internal `dist/core/prompt-templates` module), so their positional/default/slice semantics remain in the adapter, including the 1.3.0 rule that `""` and `''` are real arguments and the 1.5.1 quoting fixes. Native Durable task primitives could underpin future application workflows, but do not replace cron scheduling or issue review policy by themselves.

## Tasks, subtasks, and background hosts

Home exposes `create_task`, `read_task`, `list_tasks`, and task queue/update controls. A task's bounded brief and review lifecycle are Carmel Agent application policy; its model execution uses Pi Durable. Task conversations can delegate read-only analysis or web research with `start_subtask`, inspect it with `list_subtasks`, steer it with `send_subtask_update`, join it with `wait_subtask`, or stop it with `stop_subtask`.

Subtasks are native child conversations in the parent's Pi database, with native task ownership, persisted checkpoints, isolated model context, and the same agent's readable workspace. They receive file reads, knowledge retrieval, private session retrieval, skill loading, and, when the agent has web access permission, web search and fetch. They cannot edit, execute commands, drive the interactive browser, send notifications, create tasks, or delegate again. Each session permits four active subtasks with five-minute execution deadlines. Existing delayed background work remains recoverable.

Foreground subtasks return their answer to the calling tool. Background subtasks use native background ownership and persisted sleep/report tasks. The parent task must collect every background result before reporting completion. Stopping a parent task aborts its native background descendants. Subtasks appear inside the task detail view; legacy helper links redirect there. Ordinary working conversations can also use subtasks; stopping their foreground reply preserves already-started background work.

The server retains the Pi lease and execution resources while background work remains. After a clean shutdown or crash, it reopens registered hosts with current credentials, visible-agent access, and permitted read and network tools before resuming native tasks. An unfinished parent turn keeps recovery paused until the user resumes or stops it. The subtasks section shows host failures and offers Resume for recoverable work. Tasks that exceed Pi's restart limit now end with a visible failure; they are no longer parked or retried through a host adapter.

A subtask stores its result in native state and its own transcript, rather than pasting a second report into the parent conversation. For task-owned subtasks, only the consolidated parent result reaches Home. Standalone session subtasks publish one concise, deduplicated notice with a link, without triggering another agent summary. Existing native task/document names and helper HTTP endpoints remain compatible with saved work; the user-facing feature is Tasks. Schedules remain separate from task review.

## Durable Codemode

Carmel Agent registers Pi's native Codemode implementation and prompt section. Carmel Agent supplies its guarded execution environment, permitted native tool registry, sequential scheduling, admission limits, and browser handoff. Pi owns argument repair/validation, replay intent, nested results, output limits, script journals, cancellation of owned work, and script recovery. Nested results do not become transcript messages.

The default limits remain 60 seconds, 64 MiB of VM memory, and 250 nested calls per script. Limits are memoized in the native tool task and admitted calls use native nested-call documents; reattaching an existing nested task does not consume run admission again. The deadline includes time spent interrupted. Native `store()` and `load()` keep JSON values per conversation, commit changes only on successful scripts, and fork as of the selected entry.

Native output includes elapsed time, text markers, console grouping, and spill/image paths. The chat renders native `pi.live.nestedTools` slots, including arguments, bounded output, diagnostics, and completion summaries. Saved Codemode results render Pi's native `details.calls`. Aborted parents may have no saved call details; cancellation is visible in live state. Nested tool control hints do not terminate the model run; direct model calls retain native termination behavior.

```javascript
const result = await tools.bash({ command: "npm test" });
text({ exitCode: result.exitCode, output: result.output });
store("lastTestExit", result.exitCode);
```

## Removed compatibility layers

The previous `AgentHarness`/`AgentLane` facade, generic prompt-dispatch port, filtered event bus, old message-event reconstruction, fake queue watch, and HTTP delta batching timer are retired. Runs call native `Conversation.configure`, `submit`, `abort`, and `waitForIdle`. Steering and issue delivery read native `Submission.status()` and `InboxDoc`; stopping queued input uses `abortSubmission`.

Native `live_update.ops` now cross the shared protocol into the client. Pi owns progress batching, and HTTP supplies authentication, sequence numbers, replay bounds, and a terminal application result. Deploy server and client together: this replaces the previous message-update and tool-lifecycle event protocol. Connection snapshots include the native live-state base needed to replay subsequent deltas.

`PiRun` handles the application-specific boundary between committed input settlement and delivered HTTP observations. It waits for the idle conversation view before finalization and uses native transcript paging to recover missing committed entries. The small `SessionLog` port remains for Carmel Agent's public branch IDs and retry restoration; its implementation calls native storage operations directly.

Compaction errors come from native `pi.live.compactionFailure`, with one warning per failed task. Recovery is announced when a native compaction summary entry is placed, so a declined compaction cannot claim success. Native settings select only the current run's extensions.

The remaining bridges protect application behavior: guarded workspace/resource reads, container execution, per-user credentials and personalized catalog caches, resolved model overrides, stable saved entry/image links, and issue/cron policy. Pi 1.4.0 accepts a `Models` getter, so the session installs fresh per-run credentials on a shared lease without a forwarding proxy. Prompt argument helpers are still not public exports, and grep/find/ls have no Durable equivalents.

## Further 1.2.0 adoption

Pi's optional `models.*` Codemode helpers remain disabled. Exposing classifiers and image generation needs application policy for which models and paid operations scripts may invoke; scripts currently reach the agent's configured tools.

Deferred tools and native `tool_search` could reduce large MCP catalogs in the prompt. Adoption needs to reconcile Carmel Agent's permission and allowlist filtering with Durable's separate model-visible and program-callable tools, including discovery after reconnect.

The optional bounded `ExecutionEnv.listFiles` can support future tree listing after implementing Carmel Agent's path and mount authorization.

OpenRouter regional catalog filtering needs its configured endpoint passed into Pi's provider configuration before refresh; the cache scope alone does not configure the upstream request. Synchronous model serializers still use the shared catalog lookup and should eventually read the matching personalized catalog too.

The upgrade also brings MCP structured results that may be arrays, primitives, or null, stricter misplaced Codemode options, and provider retry/timeout fixes. Carmel Agent already passes structured MCP values through without an object-only restriction. Pi's terminal clipboard, themes, and CLI extension-start changes do not apply to Carmel Agent's web client and Durable run path. See the [1.2.0 release](https://pi.dev/changelog/releases/1.2.0), [Durable changelog](https://github.com/earendil-works/pi/blob/v1.2.0/packages/durable/CHANGELOG.md), and [MCP changelog](https://github.com/earendil-works/pi/blob/v1.2.0/packages/mcp/CHANGELOG.md).

## Prompt cache stability

Carmel Agent does not inject a clock into system instructions or user messages, matching Pi coding-agent/TUI's default prompt. For relative scheduling, the model checks time with bash when available or asks the user. Native message timestamps remain storage metadata.

Named sections reduce redundant storage writes. They preserve the request prefix when the selected model supports mid-conversation system changes; otherwise Pi collapses section updates into the leading system prompt. Keeping a changing clock out of the prompt protects conversation-history caching in both cases. MCP tools are sorted by name within each configured server, keeping native declarations and Codemode's embedded catalog stable when a reconnect returns the same tools in another order.

Pi Durable is experimental. Versions are pinned to 1.12.0, including `@earendil-works/chord`, which Pi Durable depends on at that exact version. The storage contracts, stable entry IDs, restart replay policies, and streaming/reconnect behavior are covered by integration tests. Storage errors now fail and close the native session; pending waits reject instead of retrying operations on it. Existing task and live-document versions migrate through Pi's native definitions. See the [Pi Durable announcement](https://earendil.com/posts/pi-durable/) and [upstream package documentation](https://github.com/earendil-works/pi/tree/v1.12.0/packages/durable).

## Pi 1.12.0

No storage migration, and no adapter had to change. Chord removed its app kit and workers component; Carmel Agent uses neither.

Adopted:

- Codemode scripts get up to 1 MiB of a `bash` call's output instead of the last 2,000 lines or 50 KB the model sees. Pi reads it back from the spill file through the guarded environment. The sandbox redacts credentials before writing that file, so the redaction wrapper keeps `api.outputWindow` for `bash`; clearing it would limit scripts to the tail again. An agent with command permission but neither read nor edit permission also still gets the tail, because the guarded environment refuses the read. Nested results are stored in the session database until the script settles.
- Compaction summaries have no output cap of their own. High thinking levels could use up the old cap, after which every later compaction of that conversation failed the same way. `reserveTokens`, including Carmel Agent's scaled values, now only decides when compaction starts.
- Device-code sign-in opens the provider's `verificationUriComplete` when there is one, so the code is already filled in. The code is still shown for comparison. Radius is the first provider to send it separately.
- `semver` 7.8.6 fixes a ReDoS (GHSA-rfgr-cjwv-66j6).

Not adopted:

- `ExecutionError.exited`: it explains a timeout caused by background processes that outlive the shell. On Podman the exec stream ends when the shell exits, so such a command returns its exit code immediately and never reaches the timeout.
- `ToolExecutionApi.caller`: no Carmel Agent tool does extra work to build its `structuredOutput`.
- `compareProviders`: it lists Pi's partner providers first. The settings page keeps alphabetical order.

Reviewed against 1.12.0 and still custom: the items listed under 1.9.0 below.

See the [Durable changelog](https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/CHANGELOG.md).

## Pi 1.11.0

- File and folder completion inserts the workspace path without a mention prefix. Agent mentions keep their `@`, and older drafts still recognize prefixed file references. The guarded environment preserves literal leading `@` characters and Unicode spaces. Pi handles alternate spellings for reads and edits. Host-side `find` requires the exact authorized directory because its default search would otherwise try alternate paths outside the guard.
- Codemode keeps Pi’s hook for directing mistaken direct calls to script-only tools. A nested call now returns a handle before it finishes. Carmel Agent passes that handle to Pi for parking and waits for its result before starting the next sequential operation. Saved writes and edits display the path from Pi’s `subject`, even if the arguments were truncated.
- Stopping a task uses one native abort including background subtasks. Its `withdrawn` list identifies the queued updates that never reached the agent. Ordinary chat stops keep background work running.
- Native `onRunEnd` supplies failure details for resumed turns that end without an assistant message. The conversation watch still delivers the committed transcript before the HTTP run finishes.
- Provider catalog requests refresh only the selected provider and dispose their temporary model runtime after use. Background subtasks and compactions can keep using their session’s runtime.
- Metadata migration `0020` adds a nullable `model_catalogs.source` column. Pi checks the stored Radius gateway before reusing the catalog. Older Radius entries refresh on the next network lookup. The Durable session files need no manual migration.
- When a provider suggests a default OAuth sign-in method, the settings page preselects it and lets the user change it before continuing.

See the [Pi 1.11.0 release](https://pi.dev/changelog/releases/1.11.0) and [Durable changelog](https://github.com/earendil-works/pi/blob/v1.11.0/packages/durable/CHANGELOG.md).

## Pi 1.10.0

This covers 1.9.1 and 1.10.0. Back up the session directory before deployment: Pi 1.10 writes `pi.tool` version 5, which Pi 1.9 cannot drive. Session files need no schema migration.

`FileSystem.openFileSearch` is a new optional `ExecutionEnv` member. `NodeExecutionEnv` does not implement it, so the guarded environment leaves it out, like `listFiles`.

Adopted:

- `ToolRegistration.namespace` (1.9.1): each MCP tool carries its server's Codemode namespace, so all tools share the `carmel` extension instead of one `carmel.mcp.<id>` extension per server, and `PiRun` no longer takes a separate namespace list. The `codemode` section's text and tool names are unchanged. A connected server that offers no tools is no longer listed.
- A `model` prompt section names the model each request goes to (`You are powered by the model …`), as coding-agent 1.9.1 does, for main runs and subtasks. Some models reason far less on agent turns when the prompt does not name them. It changes only when the model does, which already starts a new prompt cache.

Not adopted:

- Pending namespaces (`ToolNamespace.pending`, `Extension.namespaces`, `executeTool()`'s `namespace` option): resolution requires tools named `<namespace>__<tool>`, but Carmel Agent's MCP tool names are hashed and kept stable for saved calls. A run also still connects every enabled server first and fails to start when one cannot connect or an allowlisted tool is missing; native tool declarations need the tools up front without Codemode.
- `FileSystem.openFileSearch`: Pi ships only the interface. The mention picker browses folders through Carmel Agent's file routes.
- `NestedToolExecutionResult.structured`: Carmel Agent's Codemode wrapper forwards nested results without inspecting `structuredOutput`.
- Coding-agent's `reachesTools` change, `pi.registerPendingNamespace()`, Radius, llama.cpp thinking levels and TUI rendering: coding-agent CLI features. GPT-6.3 Astra and provider fixes such as Qwen Token Plan thinking toggles arrive through pi-ai without adapter changes.
- `StdioTransport.close()` deadline and Windows process-tree cleanup: stdio MCP servers run through Carmel Agent's container wrapper.

Reviewed against 1.10.0 and still custom: the items listed under 1.9.0 below.

## Pi 1.9.0

No storage migration. `pi.live` moves to version 4, adding `from` beside a generation or compaction backoff's `at`; Carmel Agent does not read either field.

Adopted:

- Codemode's `inlineBudget` now defaults to 0. The `codemode` section names the tools scripts can call and lists each MCP namespace in one line, instead of inlining declarations up to 3,000 tokens; scripts look up signatures and guidance with `api()`. Script-only tools such as `schedule_task` and `start_subtask` therefore reach the model by name until it asks for them, and Home's fixed-overhead budget shrinks accordingly. The tool description is about a third as long and stable across sessions.
- Script tool names match in any case or punctuation, and `searchTools(query, { namespace })` no longer ranks by the namespace's shared description.
- Only changed prompt sections and tools are sent in one `pi.system` entry, so reordered extensions or a tool installed live no longer resend the whole prompt and tool set.
- `isMcpInputSchemaDeclarable()`: an MCP tool whose input schema has a property name providers reject (`$vectorSearch`, `StartTime<`) is registered with `callers: ["tools"]`. Codemode scripts can still call it; without Codemode it is left out instead of failing every request.
- Skill and prompt-template files are parsed with Pi's `parseFrontmatter`, which also strips a BOM and accepts CRLF and lone-CR line endings, replacing the local regex parser. Bodies are still trimmed.

Not adopted:

- The Google AI Ultra plan provider (`googleAiUltraProvider(client)`). It is not in `builtinProviders()`: Google approves each app's own OAuth client, and only listed apps may use the plan. Pi's client belongs to Pi and must not be reused.
- `StdioTransport`'s process-group cleanup: stdio MCP servers run through Carmel Agent's container wrapper, which already terminates the server's process group when it exits.
- `pi.live` retry `from`: the chat does not show generation or compaction backoff yet. A retry indicator could now show elapsed backoff to a client that joins mid-wait.
- Model `label` and `rank`: only coding-agent's llama.cpp provider sets them, and Carmel Agent has no such provider.
- `discoveryCatalog(agent)`, `pi.getAllTools()`'s `outputSchema`, and `ProviderModelConfig` type fixes: subtasks do not use Codemode, and the other two are coding-agent extension APIs.

Reviewed against 1.9.0 and still custom:

- Guarded grep/find/ls: Durable still ships only read/write/edit/bash, and coding-agent's versions run on host operations.
- Skill and prompt-template discovery: `loadSkills`, `loadPromptTemplates`, and `loadProjectContextFiles` read the host filesystem directly, bypassing the guarded `ExecutionEnv`.
- Prompt argument helpers: `parseCommandArgs` and `substituteArgs` remain internal to coding-agent (`dist/core/prompt-templates`).
- Codemode admission: `createCodemodeTool` takes no deadline, nested-call cap, or abort hooks, so the wrapper in `codemode-tool.ts` stays.
- The deferred-tool instruction: native `tool_search` adds no prompt section naming deferred tools.
- `McpClient.connect()` still takes no signal, so the connection's abort race stays.
- Failure copy: classification already uses `isContextOverflow` and `isRetryableAssistantError`; the remaining patterns map provider errors to user-facing remedies.
- Small-window and Home compaction budgets, the run guard's tool-call ceiling and stall timeout, session titles, and cron scheduling are application policy with no native equivalent.

## Pi 1.8.0

Back up the session directory before deployment. Opening a session SQLite file migrates it to schema version 3, which stores task kinds, request IDs, and document kinds and keys as plain text instead of JSON string literals; Pi 1.7.0 cannot read a migrated file. Carmel Agent never queries Durable's tables directly, and its request IDs and document keys are never empty, so the stricter identity checks change nothing.

`ExecutionEnv` requires `flushDir`. The guarded environment authorizes the path for writing and delegates to `NodeExecutionEnv`, like `flushFile`.

Adopted:

- `read`, `fit-images`, and attached chat images use the `pi-images` processor (`createNodePiImages`) instead of Photon. It streams PNG rows and decodes JPEG at reduced size, so a 12-megapixel photo fits in about 0.2 s with an 18 MiB peak instead of Photon's 1.4 s and 229 MiB. It keeps the same lazy worker with a 30-second idle exit.
- Fixes arrive without adapter changes: MCP servers that reject `initialize` are spoken to with the stateless `2026-07-28` revision, Codemode warns the model when a schema-less tool's text was truncated, and more provider failures (Google `MALFORMED_RESPONSE`, Bedrock token throttling, gateway SSE failures) are retried. OpenCode Go's request size limit now counts as context overflow.

Not adopted:

- The MCP `protocol` setting and `config-schema` export: Carmel Agent's server shape differs from the `mcpServers` file format, and `auto` negotiation already covers servers of either revision.
- `McpClient.connect()` still takes no signal, so the connection's abort race stays.
- `pi.appendUsage()`, `SessionManager` session-directory changes, and `getShellConfig()`'s environment transport apply to the coding-agent CLI and Windows shells, which Carmel Agent's Durable run path does not use.

## Pi 1.7.0

This covers 1.6.1 and 1.7.0. Neither changes stored task or document versions, so 1.6 session files open without migration.

Durable's unions are tagged by `kind`. Parks are flat (`{ kind: "sleep", signals, until }`), a result has no `kind`, and wrappers tell a base's park from its result by it. `wraps` entries come from `wrapTool()`, and `beforeCompact` declines with `{ kind: "decline" }`. Carmel Agent uses none of the other renamed forms (`admit(tx, draft)`, `SignalState`, `CommitResult`, `onYield`).

Adopted:

- `toMcpModelContent` replaces `toLlmContent` for MCP results the model reads. Embedded text and JSON blobs become text instead of an omitted placeholder, and resource links name their title, type, size, and description. Redaction runs on the converted text.
- Provider fixes arrive without adapter changes: more transient failures are retried, codes such as `plugin_request_too_large` no longer count as context overflow, MCP servers that echo request IDs as strings no longer time out, and large SSE events no longer block the event loop.

Not adopted:

- `createMcpResultSchema`: scripts would receive the whole `CallToolResult` (`result.structuredContent.field`) instead of the structured value or text, which changes existing scripts and the Codemode catalog.
- `toMcpModelContent`'s `saveOutput` and `readResourceTool`: saving binary resources needs a guarded workspace write path, and Carmel Agent has no MCP resource reader.
- Codemode `models.generateImages()` options and Radius image and decision models: the `models.*` helpers stay disabled.
- Pi no longer reads `PI_TELEMETRY` and always attributes coding-agent requests. Carmel Agent sets its own `ClientIdentity`, so `PI_TELEMETRY=0` still turns attribution off.

## Pi 1.6.0

Back up the session directory before deployment. Pi 1.6 writes `pi.tool` version 4 and `pi.generation` version 3, which Pi 1.5 blocks as `task_too_old`. Live tool slots may now report `sleeping` or `waiting` for parked calls. A parked request call is hidden in the chat while its request card is open; other parked calls show as running.

Chord 1.5.1 made its v2 runtime the package root, so `Context`, `JsonValue`, and `WatchHandle` come from `@earendil-works/chord/context`, `/json`, and `/watch`. Code that calls a tool's `execute()` directly handles the new `ToolPark` return.

Adopted:

- MCP servers are Codemode namespaces. Each connected server's tools come from their own extension with `namespace: { name: mcpNamespace(id), description, instructions }`; the description is the first line of the server's `initialize` instructions (`mcpServerSummary`), and `describeNamespace()` returns the full, redacted instructions, which Carmel Agent previously dropped. Tool names are unchanged, so saved transcripts and cached prefixes stay valid.
- `normalizeMcpInputSchema` replaces Carmel Agent's object-schema coercion of MCP input schemas.
- The `fit-images` extension fits images in any tool result the model gets (MCP, Codemode `image()`) to the model's limits, sharing `read`'s lazy Photon worker.
- Grep context lines now come from ripgrep (1.5.1), so the guarded `GrepOperations.readFile` was removed. The search path is still authorized and remapped before rg starts.
- The prompt argument adapter follows 1.5.1's parsing: apostrophes inside words stay literal, `\"` escapes the open quote, and an unclosed quote is text.
- [User requests](/guide/questions-and-credentials) park their tool call on a signal instead of ending the run, and the response becomes the call's result. `PiRun` ends Carmel Agent's run once only parked work is left (`Harness.wake()` inactive with a sleeping slot); a continuation delivers the signal and resumes.
- Browser handoff, collaboration access, and session-secret redaction are one `carmel.guards` extension of per-tool `wraps`, so they apply to whichever same-named tool wins, for model calls and Codemode's nested calls alike. Wrappers return their base's park unchanged.
- Attached chat images are fitted with `fitImages` before submission, sharing `read`'s Photon worker. The notes on what changed reach the model as hidden input context, like reference excerpts.

Not adopted:

- `createMcpToolName` (`mcp__<server>__<tool>`): namespaces no longer depend on name prefixes, and renaming would change every saved MCP tool call.
- `limitMcpContent`: Durable already bounds returned tool output (`outputLimits`, 50 KB head by default), so a second MCP-only cap adds nothing.
- `validateMcpServerConfig` and `@earendil-works/pi-mcp/oauth`: Carmel Agent's server shape, secret expansion, and container transport differ from the `mcpServers` file format, and Carmel Agent has no MCP OAuth flow yet.
- Per-conversation `configure({ compaction })` and `onAbort: "keep"`: each Carmel Agent session already has its own harness settings, and collaboration replies are delivered only between runs.

## Pi 1.5.0

Tool schemas use `@earendil-works/pi-schema`. Subtask tools use its typed builders; Zod-based and MCP tools pass JSON Schema directly without TypeBox casts. Validation and argument coercion come from Pi, including for plain JSON Schema tools.

Live progress is visible immediately through conversation watches, while Pi batches its storage writes for up to one second by default. A crash may lose that last second of partial text or running tool output; settled messages and results remain durable. Commit observers are reserved for persisted changes.

Back up the session directory before deployment. Pi 1.5 writes newer `pi.live`, generation, and tool-task versions that Pi 1.4 cannot drive. Interrupted model requests now count against native retry policy, and restart-limited tasks settle with explicit errors. Carmel Agent uses the renamed filesystem watch change types and tagged commit-observer changes.

Native turn limits count tool rounds; Carmel Agent's existing guard counts individual tool calls, including nested Codemode calls, so its budget remains application policy. Guarded resource loading, script limits, and cron/review policy also retain their application adapters. See the [Durable 1.5.0 changelog](https://github.com/earendil-works/pi/blob/v1.5.0/packages/durable/CHANGELOG.md).

## Pi 1.4.0

Opening a session SQLite file migrates Pi's task table to schema version 2. Back up the session directory before deployment: a migrated file cannot be reopened by Pi 1.3.0. Carmel Agent's two session documents declare `checkpointWhen: () => false`, preserving their delta storage behavior under the new required API.

Native `HarnessOptions.models` and `settings` getters replace Carmel Agent's model forwarding proxy. Pi's `ClientIdentity` now supplies provider attribution and User-Agent headers to both Durable turns and direct model calls, replacing Carmel Agent's local header map and stream wrapper. `PI_TELEMETRY=0` still disables attribution. Pi's `compaction.modelOverrides` can set thresholds per model, but Carmel Agent already supplies scaled thresholds for the selected model at each run. Guarded resource loading, prompt argument parsing, and cron policy still need their application adapters.

The new Durable sleeping-task status and five-restart crash-loop limit apply to Pi's internal tasks. Carmel Agent does not call the removed `TaskRuntime.sleep()` API. See the [Durable 1.4.0 changelog](https://github.com/earendil-works/pi/blob/v1.4.0/packages/durable/CHANGELOG.md).

## Pi 1.3.0

The 1.3.0 bump is small on top of the 1.2.0 adoption above. These behaviors arrive through the packages Carmel Agent already calls, with no extra adapter:

- Model switching drops thinking blocks from earlier assistant messages produced by a different model, instead of sending them as text.
- OpenAI GPT-6 thinking-level changes with an API key keep the prompt cache (`compat.supportsMidConvoEffort`).
- Malformed final tool-call arguments fail validation with `argumentsError` and `arguments: {}`, instead of running on the JSON parsed before the error. The chat shows that error, including the raw text, in the tool input.
- Provider retries cover `Unable to forward upstream stream` and `The service is temporarily unavailable`. Gemini 4 sends `thinkingLevel`. Xiaomi MiMo exposes only `off` and `high`. Claude Haiku 5.5 and Opus 5 send `thinking: {type: "disabled"}` for `off`. Kimi Code uses Chat Completions at `https://api.kimi.com/coding/v1`; a `models.json` base URL for `kimi-coding` must include `/v1`. Carmel Agent has no built-in Kimi override.
- After compaction, the system baseline leads the model context when the kept history includes an assistant message.
- `toBase64` encodes images in 8 KiB chunks. Carmel Agent does not share a SQLite file with host tables, so the new storage `prefix` option is unused. Chord's host-runtime rewrite is also unused: Carmel Agent only uses `Context`, `JsonValue`, `BACKGROUND_CONTEXT`, and `withAbortSignal`.

`CodemodeSandbox.close()` now returns after requesting worker shutdown, not after the worker exits. Each Carmel Agent script waits on `onWorkerStarted` until that worker exits, so an aborted script cannot leave a thread behind. Pi's CLI also caps live workers at two across its sessions. That cap is not copied: concurrent Carmel Agent sessions each run their own script, and waiting for the worker this call started already bounds leaks to in-flight scripts. Node 24 is the runtime; the Bun hang this change avoids does not apply.

Not adopted, because 1.3.0 does not replace the custom code:

- Durable grep, find, and ls still do not exist. The guarded Agent-loop bridge stays. `ExecutionEnv.listFiles` is an optional tree listing, not those tools, and Pi's host resource loaders still bypass the guarded environment.
- Prompt helpers remain internal. The adapter keeps their semantics, including empty quoted arguments.
- Deferred tools and `@earendil-works/pi-durable/tool-search` still need Carmel Agent's permission and allowlist filtering reconciled with Durable's separate model-visible and program-callable tools.
- `models.classify()` and `models.generateImages()` stay off. Scripts may call the agent's configured tools; exposing paid classifier and image calls needs a separate policy.
- OpenRouter regional catalog filtering still needs the configured endpoint passed into Pi's provider configuration before refresh. The cache scope alone does not set that request.
- `/share`, `sessionShareDestination`, resumed-session `--tools`, themes, and terminal clipboard are CLI features. Carmel Agent's web client and Durable run path do not use them.

See the [1.3.0 release](https://github.com/earendil-works/pi/releases/tag/v1.3.0).
