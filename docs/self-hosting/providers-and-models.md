# Providers and models

Carmel Agent uses your own model provider accounts. Administrators connect providers once for the whole instance; everyone then picks models from them.

## Providers

Open **Settings → Providers** (administrators only) and choose **Add provider**. Pick a provider, optionally give it a name, and connect it:

- **API key** — for Anthropic, OpenAI, and the other providers supported by [Pi](https://pi.dev). To send a built-in provider's models through a proxy, set its **Base URL**.
- **Sign in with account** — for providers whose Pi integration supports a subscription login. **Add and sign in** saves the provider and starts the login right away.
- **A base URL** — for an [OpenAI-compatible endpoint](#openai-compatible-endpoints) or an Ollama server.

Click a provider to edit it. Providers missing an API key or sign-in are flagged in the list, and a provider with no models links to **Settings → Models** to add some.

There is one shared set of providers for the instance, and any administrator can create, edit, or delete them. Stored API keys and OAuth credentials are encrypted with `CARMEL_SECRET_KEY` and never returned to a browser; the interface only shows whether a credential is present.

### Ollama

Ollama uses its OpenAI-compatible API. The base URL defaults to:

```text
http://localhost:11434/v1
```

When Carmel Agent runs in a container, `localhost` is the container itself — use an address the server container can reach, such as the host's LAN address. Once configured, Carmel Agent can list the models available at that URL.

### OpenAI-compatible endpoints

Choose **OpenAI-compatible** for any server that speaks the OpenAI API, such as vLLM, LM Studio, llama.cpp, SGLang, LiteLLM, or a hosted gateway:

- **Base URL** — the API root, usually ending in `/v1`, for example `http://192.168.1.20:8000/v1`.
- **API key** — optional. Leave it empty for servers that need none.
- **API** — **Chat Completions** (`/chat/completions`) works with nearly every server. Choose **Responses** only if the server implements OpenAI's `/responses` API.

Carmel Agent lists the endpoint's models from its `/models` route. If the server has no such route, type the **Model ID** when adding a model.

Models from these endpoints are not in Pi's catalog, so describe them when you add one in **Settings → Models**:

- **Context window** and **Max output tokens** — the limits the server enforces. Context window defaults to the value the endpoint reports, or 128,000; max output tokens defaults to 8,192.
- **Reasoning** — turn on for thinking models so sessions offer thinking levels.
- **Image input** — turn on for vision models so images are sent to them.

Changing a provider's base URL, key, or API applies to all its models. To change a model's limits, delete it and add it again.

### Model catalogs

Model lists for Pi's providers are refreshed when the server starts and cached in the database, so they stay current without a manual step. Use **Refresh models** to update them on demand. Refresh failures are logged and never block startup.

## Models

A **model entry** is what people choose for agents and sessions. Anyone can add model entries in **Settings → Models** from the instance's providers.

![Settings → Models with a fast task model selected and three shared Claude models](/screenshots/settings-models.webp){.screenshot}

A model entry belongs to whoever created it. Mark it **Shared** so everyone on the instance can select it. The credentials behind it stay on the server either way.

People can use model entries they created, model entries marked shared, and model entries with no provider config behind them.

Deleting a model entry or provider that agents or sessions depend on requires another usable fallback model for the affected people, and is refused while a run using it is in progress.

### Fast task model

Each person can choose a **Fast task model** in **Settings → Models**. It is used for light background work such as generating session titles. Without one, the session's own model is used.

## API access

Everyone can create API keys under **Settings → API Keys** to use their models from any OpenAI-compatible client. See [OpenAI-compatible API](/reference/openai-api).

## Web search

`fetch_url` works without any key. To enable the `exa_search` tool for agents with Web access, set `EXA_API_KEY` on the server.
