# Backend adapters

Agent Bridge is the Feishu/Lark presentation and session layer. It does not
own model credentials or become a model gateway.

Each backend adapter must preserve the user's existing setup:

- Read the model catalog from the backend CLI, RPC service, or the provider
  configuration already selected by the user, such as Magpie.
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

Claude reads its selectable catalog from Magpie at
`http://127.0.0.1:3425/v1/models?limit=1000` (override with
`CLAUDE_BRIDGE_MAGPIE_URL`). Magpie publishes models for every agent, so the
bridge intersects that live catalog with Claude Code's own `availableModels`
list in `~/.claude/settings.json` (override with `CLAUDE_SETTINGS_FILE`):

- `group/claude` is always retained as the configured default; it is passed to
  `claude --model` unchanged,
- internal `auto/*` and `group/auto-*` routing aliases are always excluded,
- other agents' routing groups are excluded unless Claude explicitly allows
  them,
- Magpie model ids (`group/claude`, `5yuan/deepseek-v4.1-flash`, and so on) are
  passed to `claude --model` unchanged,
- context windows come from Magpie's catalog metadata.

CC Switch is retired. The bridge does not map ids into `ccs-claude-*`, does not
validate against a CC Switch catalog, and does not use its former port.

Chuang's app-server `model/list` may discover every provider in its registry.
The bridge narrows that live catalog to Chuang's own
`[metadata].model_list` in `/data/chuang-agent/config.toml` (override with
`CHUANG_AGENT_CONFIG`), while keeping the backend's current default model as
the first, selected entry. Bare names that exist in multiple providers are
resolved in `providers.json` declaration order; the bridge does not guess.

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
