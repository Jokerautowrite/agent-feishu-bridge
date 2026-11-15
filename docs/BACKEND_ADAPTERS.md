# Backend adapters

Agent Bridge is the Feishu/Lark presentation and session layer. It does not
own model credentials or become a model gateway.

Each backend adapter must preserve the user's existing setup:

- Read the model catalog from the backend CLI, RPC service, or the provider
  configuration already selected by the user, such as cc-switch.
- Pass the selected model identifier back to the backend unchanged.
- Let the backend resolve providers, URLs, keys, and routing.
- Never copy credentials into Feishu card state, bridge sessions, or logs.
- Never invent a selectable model that the backend has not reported.

## Adapter contract

An adapter lives under `src/infra/<backend>/` and exposes the RPC methods used
by the bridge. The model-related methods are:

```js
async listModels()
async sendUserMessage({ threadId, text, model, effort, ... })
```

`listModels()` normally returns the exact identifiers accepted by that
backend's `sendUserMessage({ model })`. If the user's provider uses a namespaced
model such as `upstream/model`, return that complete identifier and pass it
through unchanged.

An adapter may add a provider-specific display alias when the CLI and the
provider use different identifiers, but the conversion must stay inside that
adapter and be lossless.

Claude reads the model catalog from cc-switch, but the Feishu-facing identifiers
use the same `<channel>/<model>` format as Chuang. cc-switch's internal ids look
like this:

```
ccs-claude-5yuantoken--deepseek-flash
ccs-claude-deepseek--deepseek-flash[1M]
```

The `ccs-claude-<key>--` prefix is the channel routing identity: cc-switch
decodes it, picks the provider, supplies URL and credentials, and strips the
`[1M]` marker before forwarding upstream. The bridge must not invent or drop it
when calling the CLI.

The adapter therefore does a lossless two-way mapping inside
`src/infra/claude/rpc-client.js`:

| Feishu / session value | CLI value |
|---|---|
| `5yuan/deepseek-v4.1-flash` | `ccs-claude-5yuantoken--deepseek-v4.1-flash` |
| `deepseek/deepseek-flash` | `ccs-claude-deepseek--deepseek-flash[1M]` |

- reads the catalog from `http://127.0.0.1:15721/v1/models?limit=1000`
  (`anthropic-version: 2023-06-01`, `x-api-key: PROXY_MANAGED`),
- publishes `<channel>/<model>` ids (`CLAUDE_BRIDGE_CHANNEL_ALIASES` maps the
  cc-switch key `5yuantoken` to the short Chuang name `5yuan`),
- maps the selected display id back to the exact cc-switch id, including the
  `[1M]` marker, right before `claude --model`,
- inherits the bridge environment (`ANTHROPIC_BASE_URL` points at cc-switch,
  credentials are managed by it),
- rejects an ambiguous bare model name that exists in more than one channel
  instead of guessing.

It does not read the cc-switch database, does not call any provider's upstream
`/models`, and holds no provider keys of its own.

Codex can present its app-server catalog with one display prefix from
`AGENT_BRIDGE_MODEL_DISPLAY_PREFIX`. The selected `<prefix>/<model>` identifier
is converted back to the bare app-server model immediately before `turn/start`
or `turn/steer`. Only the configured prefix is stripped; a different provider
prefix is passed through unchanged.

## Registration

Register the adapter in `src/infra/backend-registry.js`:

```js
myagent: {
  modulePath: "./myagent/rpc-client",
  exportName: "MyAgentRpcClient",
  modelCatalogSource: "myagent-config",
},
```

The optional `modelCatalogSource` documents where model discovery comes from.
It is diagnostic metadata, not a second model configuration.

## Fallbacks

An adapter may use its own configuration as a fallback when live discovery is
temporarily unavailable. The fallback must still produce identifiers that the
same backend accepts.

Codex also has an optional bridge-side opencodex `/v1/models` fallback. This is
declared as backend capability `opencodexModelFallback` and must not be enabled
for another backend merely because it also has a `/models` endpoint.

## Adding a backend

1. Implement the RPC methods under `src/infra/<backend>/`.
2. Make `listModels()` read the user's existing model/provider configuration.
3. Return only identifiers accepted by `sendUserMessage()`.
4. Register the adapter and run its adapter test.
5. Add a contract case proving a catalog identifier is passed through
   unchanged and no credential enters bridge state.
