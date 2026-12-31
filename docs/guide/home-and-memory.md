# Home and memory

**Home** is your private, continuous conversation with an agent. Where sessions are separate conversations you start and finish, Home is the one place you and the agent keep talking: it is where messaging apps connect, where task results and scheduled notices arrive, and where the agent keeps private memory about you.

Every person has their own Home with each agent they use, including shared agents. Nobody else sees your Home or its memory.

## Using Home

Open **Home** in the agent navigation. Home loads history page by page, so it stays fast however long it gets.

![A Home conversation in which the agent drafts a first-day agenda for a team offsite as a table](/screenshots/home.webp){.screenshot}

- **New context** starts a fresh model context while keeping the history, saved memory, and background work. Use it when a topic is finished. Finish or stop the current reply first.
- **Clear history** removes the conversation history and starts an empty Home. Saved memory, tasks, schedules, and messaging app connections stay. Finish or stop the current reply first.
- **Stop Home** stops the current reply and clears pending messages, across the web and messaging apps. Tasks and schedules keep running. Automated Home replies stay paused until you send another message.

All three are in the command palette (<kbd>/</kbd> in an empty composer). Messaging apps offer them as `/new`, `/clear`, and `/stop`.

Home is a coordinator. For multi-step investigation, implementation, or broad verification, ask it to create a [task](/guide/tasks) — results come back to Home with a link to the evidence. Home can also create, queue, update, and stop tasks for you.

Home has a smaller context budget than other sessions: during a long run it summarizes earlier context to stay responsive.

## Memory modes

Open **Memory** in Home to choose how memory works:

| Mode                    | Behavior                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Learn from Home**     | The default. After a short idle period or a batch of exchanges, your Home model extracts lasting preferences, facts, confirmed answers, and decisions. |
| **Remember when asked** | No background learning. Saving when you ask, editing, and recall still work.                                                                           |
| **Off**                 | Stops recall without deleting any notes.                                                                                                               |

::: info
Learning makes background model calls, which may incur provider usage. Turning learning on does not scan old conversations.
:::

## What gets remembered

By default, automatic learning uses Home messages only. To include ordinary conversations with the same agent, turn on **Also learn from future messages in other sessions** under **Learn from Home**. The agent checks for recurring patterns daily and when you choose **Tidy**. It only considers messages sent after you enable the setting. Task runs, issue sessions, and collaborations are excluded.

This setting controls what gets saved as memory. Home can still search earlier conversations when answering you.

The model can read assistant replies for context. Each automatically learned fact needs a supporting quote from you. Home looks for lasting preferences, confirmed facts, and settled decisions. It skips tentative plans and one-off instructions. Dated facts are saved with an expiry. Notes learned directly from Home link to the source message.

When something new is remembered, a quiet **Remembered** notice appears. Open it to review the note or undo the change.

## Core notes and topics

Memory has two layers.

**Core** notes are loaded before every Home reply, without a tool call. They hold who you are, your lasting preferences and constraints, and standing decisions. Core is limited to 200 lines / 24,000 bytes; pinned notes and health or diet constraints take priority. When core fills, older unpinned notes move to topics automatically — nothing is deleted.

**Topics** group details about a project, person, trip, place, or domain. Each fact keeps its own source and edit history. Topics can have aliases, such as **food → dinner, restaurants, cuisine**, which help recall find it. A compact topic index is always available to Home, and relevant passages are recalled automatically.

Before each reply, Home automatically receives:

- your core notes,
- the topic index,
- relevant passages from up to four topics,
- up to four matching excerpts from earlier conversations and tasks, and
- a brief of the last 48 hours of work across your tasks and sessions.

Home can search or read the full notes when it needs more detail.

## Managing memory

The **Memory** panel shows **Default context** with its line and byte usage, **Topics**, and **Shared across agents**.

![The Home memory panel with the Learn from Home mode selected and core notes for reply style, schedule, role, and travel](/screenshots/home-memory.webp){.screenshot}

- **Use as core** and **Move to topics** control where a note lives.
- **Edit** a note, enable **Share across my agents**, then select **Save memory** to share a personal fact. Only you can approve sharing or change a shared note. Turn off the same switch to make it private again.
- Edit a note's text, title, aliases, or expiry in the editor. Edit history lets you restore earlier revisions.
- **Tidy** removes expired notes, merges duplicates, moves finished or subject-specific entries out of core, and checks for contradictions. Related facts stay separate within each topic.

Scheduled Tidy only changes private, unpinned notes learned automatically. When you choose **Tidy**, it can also change private, unpinned notes you wrote or edited yourself. **Undo tidy** is available until the notebook changes again. Deleting or forgetting a note clears the affected notebooks’ undo history.

### Removing a memory

All three actions remove the saved note and its revision history. Choose the action based on what you want to happen to the conversation.

| Action                     | What happens to the source messages?                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Delete note**            | The conversation stays searchable and available for recall. The agent may learn the fact again.                                                                                                                     |
| **Forget**                 | You can still read and search the conversation. Home skips linked exchanges in automatic recall, recent work, agent search tools and future learning.                                                               |
| **Delete source messages** | Review the linked exchanges and select **Delete permanently** to forget the note and erase those messages from the conversation and search. This includes replies, images and tool results. Other saved notes stay. |

Choose **Delete source messages** while the note is still available, in the Home where it was saved. Only you can confirm deletion. Finish active replies and remove any public link to the conversation first. Separate copies, such as earlier forks, exports and messages in other apps, remain.

**Forget all** applies Forget to every note saved in this Home. Forget blocks matching facts from automatic learning, though it can miss paraphrases. You can explicitly save a fact again. This leaves the original exchanges excluded from recall.

Source filtering and deletion require a link to a specific message. Older notes may have only a quote. Home never guesses which message to delete. Forget leaves the current model context intact. Use **New context** if the detail is still in the current conversation.

## Search and indexing

By default, recall uses keyword and alias matching. For semantic recall, open **Search and indexing** in the Memory panel and turn on **Semantic search**. It appears once an administrator has set up an [embedding endpoint](/guide/knowledge#semantic-search). Semantic search sends note text and search queries, including Home messages used for recall, to that endpoint. The index is separate for each person and agent, and Knowledge itself can stay disabled.

Automatic recall falls back to keywords if semantic search fails or takes longer than five seconds.

## Privacy

Your notes are private to your Home with that agent unless marked **Shared across agents**. Ordinary sessions, task runs, background notices, and other people using the same shared agent never receive your notes or topic index.

## Troubleshooting learning

The Memory panel shows a last-check line with the outcome of the most recent learning attempt, whether it came from a tool call or reply text, and any rejected fields. If learning seems to miss things, first check that the mode is **Learn from Home**. Learning accepts at most eight new candidates per batch and has a daily limit on background calls. Administrators can find the last attempt's route, model, stop reason, token usage, and rejected candidates in `home_memory_settings.last_capture` in the database.

## Memory tools

Home exposes these tools to the agent. They are not available in ordinary sessions or task runs. If an edit or replacement matches multiple notes, the agent must clarify which one you mean before retrying with its ID.

| Tool            | Purpose                                                                                |
| --------------- | -------------------------------------------------------------------------------------- |
| `memory_search` | Search notes across core and topics.                                                   |
| `memory_read`   | Read a note or topic by `query` or `id`.                                               |
| `memory_save`   | Save a note. Accepts `until` (`YYYY-MM-DD`) and `replaces` to supersede an older note. |
| `memory_edit`   | Edit a note found by `query` or `id`.                                                  |
| `memory_forget` | Forget matching notes by `query` phrase or `id`.                                       |

## Storage

The server database stores notes, revisions, search indexes, and up to three sets of changes per notebook for **Undo tidy**. Undo records contain the previous versions of changed or removed notes and the IDs of new notes. When `CARMEL_SECRET_KEY` is configured, the server encrypts the undo payloads. Forgetting a note removes its search entries and clears the affected notebooks’ undo history.

When upgrading from a version that allowed automatic sharing, previously shared notes become private. You can share them again in the editor. The upgrade removes old file-based undo snapshots. Saved notes and their edit histories stay intact.

Home memory follows the core-notebook and topic-note structure of [OpenMausBot](https://github.com/milind-soni/OpenMausBot).
