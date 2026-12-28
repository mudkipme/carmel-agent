# Knowledge

Knowledge lets an agent search and cite your reference documents. You register folders of Markdown files, Carmel Agent indexes them, and the agent uses `knowledge_search` and `knowledge_read` to find passages and quote them with citations.

Knowledge is agent-wide: everyone who can use a shared agent can search its Knowledge, subject to the agent's read permission. It is separate from [Home memory](/guide/home-and-memory), which is private to each person. Knowledge never indexes conversations or memory.

The agent needs the **Read files** permission. The server indexes and searches the documents itself, so no container runtime is required.

## Set up Knowledge

1. Open **Agent Settings → Knowledge** (or **Knowledge settings** on the agent's Knowledge page) and turn Knowledge on. Only the agent's owner can change these settings.
2. On the agent's Knowledge page, **add a source**: a folder inside the agent's working folder or one of its mounts. Relative paths are relative to the working folder. Describe what the collection is useful for, so the agent knows when to search it.

Carmel Agent indexes the source right away and checks it for changes about every five minutes. **Refresh index** checks immediately.

Only Markdown files up to 2 MiB are indexed. Hidden folders, build output, dependency folders, and symlinks are skipped.

## Semantic search

Keyword search works out of the box. To also find passages by meaning, an administrator connects an embedding model under **Settings → Embeddings**. It serves every agent, and [Home memory](/guide/home-and-memory#search-and-indexing) for people who turn that on.

| Provider          | Base URL                                                                  | Example model            |
| ----------------- | ------------------------------------------------------------------------- | ------------------------ |
| OpenAI-compatible | The URL before `/embeddings`, such as `https://api.openai.com/v1`         | `text-embedding-3-small` |
| Ollama            | `http://localhost:11434/v1`, after `ollama pull` has downloaded the model | `embeddinggemma`         |

Saving requests a test embedding first, so a wrong URL, key, or model is reported there. When the server runs in a container, `localhost` is that container: use an address it can reach, such as `http://host.containers.internal:11434` with Podman.

::: warning
The text of every indexed document, and every semantic search query, is sent to this endpoint. Use a local model if the documents must not leave your network.
:::

Carmel Agent then embeds all sources in the background and remembers which documents are done. New and changed documents are embedded as they are indexed, and an interrupted job continues where it stopped, also after a restart. Switching to another endpoint or model embeds everything again.

Passages hold roughly 900 tokens, so choose a model that accepts at least 1,024. Documents the endpoint rejects are listed on the Knowledge page; the others stay searchable.

## Searching

Open the agent's **Knowledge** page to search your sources yourself. In conversations, the agent sees a short catalog of the sources (up to 20 sources / 6,000 characters) and decides when to search. The bundled `knowledge-search` skill teaches it the search modes, how to verify passages, and how to cite them.

| Mode                      | Finds                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| **Fast** (`fast`)         | Keywords in titles, paths, and text. Quoted phrases and IDs such as `DEC-0054` must match. |
| **Semantic** (`semantic`) | Passages with a similar meaning.                                                           |
| **Hybrid** (`deep`)       | Both, merged by rank.                                                                      |

Semantic and hybrid search fall back to keywords, with a notice, when the embedding endpoint is missing or unavailable.

Search results are always checked against the current file: Carmel Agent reopens each document and compares its hash with the indexed revision before returning text. Stale, deleted, disconnected, or no-longer-permitted documents are left out, so an old index never serves removed content.

## Storage

The index, embeddings, and embedding status are kept in `carmel-agent.sqlite`, and the endpoint's API key is encrypted like other provider credentials. The index can always be rebuilt from the sources. Deleting an agent or disconnecting a source removes its index but never touches the source documents.
