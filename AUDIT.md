# Technical audit and validation report

## Executive summary

The confirmed reasoning bug was in `rewriteBody()`: when Claude Code omitted `thinking`, the original gateway injected `{ "type": "disabled" }`. The revised gateway forces both the DeepSeek thinking toggle and effort on every inference request:

```json
{
  "thinking": { "type": "enabled" },
  "output_config": { "effort": "max" },
  "model": "deepseek-v4.1-flash"
}
```

The gateway does not silently retry with a lower effort. If the upstream rejects the requested configuration, its error is returned.

This also overrides the original optimization that disabled thinking for Claude Code background classifier requests. Those background calls and subagent requests now receive maximum reasoning too, as requested, which can increase latency and token usage.

## Findings and changes

| Area | Original finding | Final treatment |
|---|---|---|
| Reasoning | Missing `thinking` was explicitly changed to `disabled`; explicit client values were not normalized | Force `thinking.type=enabled` and `output_config.effort=max` for every POST Messages request |
| Model mapping | The body model was already overwritten with a fixed model | Preserve the fixed `deepseek-v4.1-flash` model and confirm that exact ID in the OpenCode Go catalog |
| Model discovery | Static list and model-detail routes were present | Preserve both routes and update advertised thinking/effort capabilities |
| Relay authentication | Hard-coded `x-relay-access` gate was already in dispatch before route selection | Keep it first in dispatch; require a 64-hex source constant; reject the placeholder |
| Exposed credential | The uploaded source contained a real relay token | Do not copy it into the deliverable; require a freshly generated token |
| Upstream key | Incoming Bearer or `x-api-key` was extracted and reset as upstream Bearer authorization | Preserve; never log it or forward the relay token |
| Headers | A strict allowlist was already used | Preserve Anthropic protocol/session headers; keep hop-by-hop, identity, access-token and API-key headers out of the pass-through allowlist |
| User-Agent | The requested exact value was already present | Preserve `claude-cli/2.1.332 (external, cli)` |
| Session ID | Gateway already resolved client/session metadata and generated a fallback | Preserve native Claude session ID and provide `x-opencode-session` |
| Streaming | The original relay passed `upstream.body` directly | Preserve direct `ReadableStream` handoff; do not parse or aggregate SSE |
| Caching | Most responses used `no-store` and upstream fetch used `cache: no-store` | Apply no-store directives to function responses and upstream fetches |
| Vercel routing | The original source referenced a `vercel.json` that was not uploaded | Supply an explicit catch-all rewrite and function duration configuration |
| Runtime | The source used Node APIs but no package/runtime pin was supplied | Use Vercel's Node.js 26 runtime and native ESM |
| HTTP/2 | The source used built-in `fetch` but did not pin the runtime | Pin Node 26, whose Vercel runtime uses HTTP/2 by default for built-in `fetch` when the upstream supports it |

## Reasoning support and limitation

DeepSeek's Anthropic Messages API reference documents:

- `thinking.type`: `enabled`, `disabled`, or `adaptive`.
- `output_config.effort`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `ultra`, or `max`.
- `max` selects the maximum documented effort.
- `thinking.type` takes precedence when deciding whether thinking is enabled.
- `budget_tokens` is ignored and is not a way to set the actual reasoning budget.

OpenCode Go's current catalog lists the model ID `deepseek-v4.1-flash`. Its native API is OpenAI Chat Completions; OpenCode's harness documentation says every text model is also available through other API formats and Console translates requests when needed. This gateway therefore uses OpenCode's documented Anthropic Messages path, but that path is translated before reaching DeepSeek.

DeepSeek documents `output_config.effort` for its Anthropic Messages API and `reasoning_effort` for its native OpenAI Chat Completions API. The public OpenCode documentation does not specify the exact mapping of this effort field through the translation layer. Therefore this package guarantees that the request sent to OpenCode contains the documented Anthropic maximum-effort fields, but it does not claim that provider-side execution has been live-verified. A live test using the user's Go key is still required to establish that the translation layer applies `max` end-to-end.

DeepSeek also documents a constraint: selecting a specific named client tool with `tool_choice` requires non-thinking mode and returns `400` if thinking is enabled. This gateway intentionally does not turn thinking off for such a request; it surfaces the error rather than silently falling back.

OpenCode Go's workspace privacy settings must also allow **Global** regions for DeepSeek V4.1 Flash. Without that setting, the model may be unavailable even when the API key is valid.

## Vercel design

- Runtime: Node.js 26.x, selected through `package.json`.
- Compute: Fluid Compute explicitly enabled in `vercel.json`; this provides the documented 300-second default/max on Hobby and up to 800 seconds on Pro/Enterprise under the standard Fluid limits.
- Handler: Vercel Web Standard `fetch` export at `api/gateway.js`.
- Cancellation: `supportsCancellation: true`; client disconnects propagate through `request.signal` to abort the upstream fetch.
- Routing: catch-all rewrite passes the original path to the handler in `__gateway_path`; the handler also accepts direct `/api/v1/...` paths.
- Duration: 300 seconds, selected as a cross-plan-safe cap. Vercel counts the time spent streaming in the invocation duration, so long streams can still be terminated at the configured/platform limit.
- HTTP/2: Vercel's Node.js 26 runtime documents HTTP/2 by default for built-in `fetch` when the upstream supports it. Protocol negotiation is automatic; the gateway does not pretend an HTTP header enables HTTP/2.
- Request body: default application cap is 4 MiB, below Vercel's default 4.5 MiB inbound limit. Larger request bodies require Vercel's separate 20 MiB public-beta prerequisites.
- Response body: Vercel's ordinary response payload limit is 4.5 MiB; streamed responses avoid that limit, so the upstream body is returned as a stream.
- Caching: `fetch` uses `cache: "no-store"`; responses include `Cache-Control`, `CDN-Cache-Control`, and `Vercel-CDN-Cache-Control` no-store directives.
- Dependencies: none.

## Validation performed

Local validation was performed in the available container using Node.js 22.16.0 (the deployment target is pinned to Node.js 26.x):

- `node --check api/gateway.js` — passed.
- `npm test` — 13 tests passed.
- `package.json` and `vercel.json` — parsed as valid JSON.
- Unit tests cover model discovery, model details, relay auth precedence, placeholder rejection, reasoning/model rewriting, session-header handling and fallback, API-key forwarding, direct stream handoff, cache headers, upstream 401 handling, client cancellation, token-count fallback, and warm-up routing.
- The original relay token was checked not to be present in the generated source or documentation.

## Not verified in this environment

- No Vercel deployment was performed. The Vercel CLI is not installed in the execution environment.
- No authenticated OpenCode Go request was made because no OpenCode Go key was supplied.
- No live Vercel Node.js 26 HTTP/2 negotiation was measured. The implementation relies on Vercel's documented Node 26 built-in `fetch` behavior; the local test runtime was Node 22 and had no external network access.
- The Vercel rewrite configuration was JSON-validated and checked against the documented rewrite syntax, but was not exercised in a deployed preview.

Do not treat the above unverified platform/provider checks as completed deployment verification. Deploy a Preview first, test `/api/v1/models`, then run one authenticated inference request and inspect the actual upstream response/usage before promoting to Production.

## Official documentation reviewed

- Vercel Node.js runtime: https://vercel.com/docs/functions/runtimes/node-js
- Vercel rewrites: https://vercel.com/docs/routing/rewrites
- Vercel function cancellation and Fluid Compute config: https://vercel.com/docs/project-configuration/vercel-json
- Vercel Fluid Compute: https://vercel.com/docs/fluid-compute
- Vercel function duration: https://vercel.com/docs/functions/configuring-functions/duration
- Vercel function limits: https://vercel.com/docs/functions/limitations
- Vercel streaming: https://vercel.com/docs/functions/streaming-functions
- Vercel Node.js 26 / HTTP/2 release: https://vercel.com/changelog/node-js-26-lts-is-now-generally-available-on-vercel
- OpenCode Go model catalog and model IDs: https://opencode.ai/docs/console/go/
- OpenCode harness API paths, base URLs, protocol translation and session headers: https://opencode.ai/docs/console/harnesses/
- OpenCode model/native API catalog: https://opencode.ai/docs/console/models/
- DeepSeek Anthropic API: https://api-docs.deepseek.com/guides/anthropic_api/
- DeepSeek Messages API: https://api-docs.deepseek.com/api/create-message/
- DeepSeek thinking mode: https://api-docs.deepseek.com/guides/thinking_mode/
