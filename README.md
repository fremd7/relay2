# Claude Code -> Numes -> Vercel Gateway

A Vercel Node.js gateway that accepts Anthropic Messages requests from Claude Code, converts them to Numes' OpenAI-compatible Chat Completions protocol, and translates JSON and SSE responses back to Anthropic Messages. It preserves the Claude-facing /v1/messages and /v1/models routes while using Numes for model discovery and inference.

## Project files

~~~text
api/gateway.js          Vercel function, authentication, routing, request limits
api/numes-adapter.js    Anthropic <-> Numes/OpenAI Chat Completions conversion
vercel.json             Catch-all rewrite and 300-second function duration
package.json             Node.js 26 ESM package and validation scripts
test/gateway.test.js     Offline integration tests with a mocked Numes API
~~~

## 1. Configure Numes

Create an inference API key in Numes. Inference keys use the sk- prefix; management keys (mk-) are not accepted on model and chat inference routes.

Set the canonical model ID in the Vercel project:

~~~text
NUMES_MODEL=author/model
~~~

Use an ID returned by Numes GET /api/v1/models, for example openai/gpt-6-luna. Do not use a client display alias, router alias, or provider-prefixed local model name. The configured NUMES_MODEL is the single upstream model used for all existing Claude Code model aliases. The aliases and display names exposed to Claude Code remain unchanged: claude-fable-5-2 (Claude Fable 5.2), claude-sonnet-5-5 (Claude Sonnet 5.5), and claude-opus-5-5 (Claude Opus 5.5). The original alias is echoed in the Anthropic response; only the upstream Numes request uses NUMES_MODEL.

Numes API base URL: https://api.numes.ai/api/v1

## 2. Configure the relay access token

The gateway has a source-code constant named ACCESS_HEADER_VALUE. Replace its current value with a newly generated 64-character hexadecimal token before deploying:

~~~bash
openssl rand -hex 32
~~~

In Claude Code Desktop, configure this value under Custom inference headers:

~~~text
x-relay-access: <the-same-64-character-token>
~~~

The relay access token is independent of the Numes API key. It is checked before route handling, is not forwarded upstream, and is not a Vercel environment variable.

## 3. Configure Claude Code Desktop

- Gateway base URL: https://YOUR-VERCEL-DOMAIN/api
- Gateway API key: your Numes inference key (sk-...)
- Custom inference header: x-relay-access: <your-hard-coded-token>

The gateway accepts the Numes key from Authorization: Bearer ... or x-api-key and forwards it only as Authorization: Bearer ... to Numes. The relay access header is never forwarded.

## 4. Numes protocol mapping

| Claude / Anthropic input | Numes Chat Completions |
|---|---|
| POST /v1/messages | POST /api/v1/chat/completions |
| system and message content | messages with system/user/assistant/tool roles |
| tools[].input_schema | tools[].function.parameters |
| tool_choice: any | tool_choice: required |
| thinking | reasoning: { effort: "max" } |
| metadata.user_id session hint / Claude session header | session_id and X-Session-Id |
| Anthropic image blocks | OpenAI image_url content parts |
| Anthropic PDF document blocks | Numes file content parts |
| Numes Chat Completion JSON | Anthropic Message JSON |
| Numes SSE chunks | Anthropic Messages SSE events |

The gateway forces reasoning.effort=max for every inference request. It does not forward client-supplied lower-effort values or reasoning text from prior turns. Reasoning output is not exposed to the client. This setting requests Numes' maximum supported reasoning effort; the selected model and endpoint still determine whether the parameter is supported.

Supported input content includes text, PNG/JPEG/GIF/WebP images, PDF documents, and base64 audio in supported formats. Unsupported Anthropic content-block types fail with a clear 400 response instead of silently dropping content. Tool calls and tool results are mapped to OpenAI function calls and tool messages. JSON structured output is mapped when the request contains an Anthropic JSON Schema format.

The gateway keeps the client-facing Anthropic /v1/messages route; it does not expose a raw OpenAI endpoint. GET /v1/models returns the original local Claude alias catalogue, with the same IDs and display names as before this Numes integration. GET /v1/models/{id} resolves those same aliases locally and does not query Numes. Every known or legacy client model name is used as the Anthropic-facing alias, while inference is routed to the canonical model configured in NUMES_MODEL.

## 5. Session affinity

Numes supports session_id in the request body and X-Session-Id as a header; the body value takes precedence. The gateway preserves a supplied body session ID or recognized client session header, otherwise it derives a session UUID from Claude metadata when available and generates a fallback ID. This allows Numes to maintain sticky routing across turns.

## 6. Endpoints

- GET /api/v1/models — stable local Claude alias catalogue (same IDs and display names as the prior gateway).
- GET /api/v1/models/{id} — one of the original Claude model aliases.
- POST /api/v1/messages — authenticated Anthropic-to-Numes inference.
- POST /api/v1/messages/count_tokens — returns 404; the gateway does not invent an upstream token count.
- HEAD /api/hello — authenticated warm-up endpoint.

The Vercel rewrite also accepts the same routes without the /api prefix.

## 7. Streaming and errors

Streaming requests are translated incrementally from Numes SSE to Anthropic Messages SSE. The adapter handles text deltas, tool-call argument deltas, final usage chunks with an empty choices array, and the [DONE] marker. SSE comment lines are ignored. Reasoning deltas are not emitted to the client. Responses retain no-store cache directives and client cancellation aborts the upstream request.

Numes HTTP errors are converted to Anthropic-shaped error envelopes. HTTP 401 is normalized to a safe credential error; the gateway does not return the API key or raw credential details. Retry-After and Numes request identifiers are retained when present.

## 8. Deploy to Vercel

1. Set NUMES_MODEL in the Vercel project's environment variables.
2. Rotate ACCESS_HEADER_VALUE in api/gateway.js and configure the matching Claude custom header.
3. Keep the directory structure shown above at the project root.
4. Use the Other framework preset if prompted. The project selects Node.js 26.x and ESM.
5. Deploy a preview first:

   ~~~bash
   npx vercel@latest link
   npx vercel@latest deploy
   ~~~

6. Test GET /api/v1/models, a non-streaming message, a streaming message, and tool calls using a real Numes inference key.
7. Deploy production only after the preview tests pass:

   ~~~bash
   npx vercel@latest deploy --prod
   ~~~

vercel.json explicitly enables Fluid Compute, a 300-second function duration, and Node.js request cancellation. The duration includes the time spent streaming. Vercel's Node.js 26 runtime uses the built-in fetch; HTTP/2 is negotiated by the runtime when supported by the upstream service.

## 9. Request size and local validation

- Default application request cap: 4 MiB, below Vercel's default 4.5 MiB inbound request limit.
- MAX_REQUEST_BYTES can adjust the application cap but cannot exceed the configured Vercel platform limit.
- Request JSON is buffered because the message protocol and model fields must be translated.
- Streaming responses are returned as streams; the adapter parses and transforms SSE events incrementally rather than buffering the full completion.
- Upstream requests use cache: no-store.

Run local checks with Node.js 26:

~~~bash
npm test
npm run check
~~~

Tests use Node's built-in test runner and a mocked Numes API. They do not consume Numes credits, validate the API key against the live service, or verify a Vercel deployment. A real-key preview smoke test is still required.
