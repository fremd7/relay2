# Claude Code -> OpenCode Go -> DeepSeek V4.1 Flash Gateway

A single Vercel Node.js Function that accepts Anthropic Messages requests from Claude Code Desktop, authenticates the relay, forces the fixed OpenCode Go model and maximum DeepSeek reasoning effort, then relays the upstream response stream.

## Project files

```text
api/gateway.js       Gateway implementation
vercel.json          Catch-all rewrite and 300-second function duration
package.json         ESM package and Node.js 26 runtime selection
test/gateway.test.js Local unit tests (Node's built-in test runner)
```

## 1. Set the hard-coded relay token

Open `api/gateway.js` and replace the placeholder assigned to `ACCESS_HEADER_VALUE` with a newly generated 64-character hexadecimal value:

```bash
openssl rand -hex 32
```

Paste the generated value into the source constant. The gateway rejects every request until this constant contains exactly 64 hexadecimal characters. Do not reuse the token from the originally uploaded file; rotate it because it was shared.

In Claude Code Desktop, configure the same value under **Custom inference headers**:

```text
x-relay-access: <the-same-64-character-token>
```

The relay token is hard-coded in source as requested. It is not a Vercel environment variable and is never forwarded to OpenCode.

## 2. Configure Claude Code Desktop

- Gateway base URL: `https://YOUR-VERCEL-DOMAIN/api`
- Gateway API key: your OpenCode Go key (`oc_sk_...`)
- Custom inference header: `x-relay-access: <your-hard-coded-token>`

The gateway accepts the OpenCode Go key as either `Authorization: Bearer ...` or `x-api-key`; Bearer takes precedence. It forwards that key to the fixed OpenCode origin as a Bearer credential.

## 3. Deploy to Vercel

1. Keep the directory structure shown above at the project root.
2. Replace the relay token placeholder before exposing the deployment.
3. Use Vercel CLI 65.8.0 or later (required for Node.js 26 prebuilt deployments) and select the **Other** framework preset if prompted:

   ```bash
   npx vercel@latest --version
   npx vercel@latest link
   ```

4. Deploy a preview:

   ```bash
   npx vercel@latest deploy
   ```

5. In OpenCode Console, open Workspace Settings > Privacy and enable **Global** under Regions for DeepSeek V4.1 Flash. The Go documentation lists this as a prerequisite for the restricted DeepSeek model.

6. Test the preview endpoints, then deploy production:

   ```bash
   npx vercel@latest deploy --prod
   ```

`package.json` selects Node.js 26.x and ESM. Vercel's Node 26 runtime uses HTTP/2 by default for built-in `fetch` when the upstream supports it. Do not set `VERCEL_FETCH_DISABLE_H2=1` if you want HTTP/2 negotiation enabled.

`vercel.json` explicitly enables Fluid Compute, sets a 300-second function duration, and enables Node.js request cancellation. The duration is the cross-plan-safe ceiling and includes time spent streaming. Client disconnects propagate through `request.signal` to cancel the upstream fetch. Pro/Enterprise deployments may raise the duration within their plan's supported limits if longer streams are required.

## 4. Endpoints

- `GET /api/v1/models` — local Claude-compatible model catalog.
- `GET /api/v1/models/{id}` — local model detail.
- `POST /api/v1/messages` — authenticated OpenCode Go inference.
- `POST /api/v1/messages/count_tokens` — returns 404; the optional upstream token-count route is not documented, so Claude Code can use its local estimate.
- `HEAD /api/hello` — authenticated warm-up endpoint.

The rewrite also accepts the same routes without the `/api` prefix.

## 5. Reasoning behavior

Every inference request is rewritten to:

```json
{
  "thinking": { "type": "enabled" },
  "output_config": { "effort": "max" },
  "model": "deepseek-v4.1-flash"
}
```

Client-supplied lower or disabled settings are overwritten. If the upstream rejects the maximum-effort request, the gateway returns the upstream error; it does not retry with a lower effort.

The gateway speaks Anthropic Messages to OpenCode Go. OpenCode documents that every text model is available through the other API formats, with Console translating when the model does not natively speak that protocol. DeepSeek V4.1 Flash is listed with OpenAI Chat Completions as its native API; the Anthropic route is therefore translated. DeepSeek uses `output_config.effort` on its Anthropic Messages API and `reasoning_effort` on its native OpenAI Chat Completions API. The public OpenCode documentation does not specify the exact mapping of this effort field through the translation layer. Confirm the effective setting with an authenticated Go integration test and provider-side usage/response evidence before treating provider-side effort as independently verified. DeepSeek also documents that a named-tool `tool_choice` requires non-thinking mode; if Claude Code sends that special form, the forced thinking configuration can produce an upstream 400. This gateway deliberately returns that error instead of silently disabling reasoning.

## 6. Request size and streaming

- Default application request cap: 4 MiB, below Vercel's default 4.5 MiB function request limit.
- Vercel also limits ordinary non-streamed responses to 4.5 MiB; streamed responses avoid that response-body cap, which is why the upstream stream is returned directly.
- Optional `MAX_REQUEST_BYTES` can raise the application cap, but Vercel's 20 MiB public-beta body support additionally requires Fluid Compute, Performance (4 GB) memory, and `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1` in the relevant deployment environment.
- Request bodies are read and rewritten only because JSON fields must be changed.
- Upstream response bodies are passed through as `ReadableStream` objects. The gateway does not parse or aggregate SSE chunks.
- Cache-control headers and `fetch(..., { cache: "no-store" })` disable gateway caching.

## 7. Local validation

Run:

```bash
npm test
node --check api/gateway.js
```

The tests use Node's built-in test runner and a mocked upstream; they do not consume an OpenCode Go key or make live provider requests.
