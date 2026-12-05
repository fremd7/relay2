# Numes compatibility implementation report

## Summary

The gateway has been adapted from OpenCode Go / DeepSeek routing to Numes' OpenAI-compatible Chat Completions API. The client-facing protocol remains Anthropic Messages so Claude Code can keep using the existing /v1/messages and /v1/models routes.

## Numes contract used

The implementation follows the Numes API contract documented at:

- API overview: https://numes.ai/docs/api-reference/overview
- Authentication: https://numes.ai/docs/api-reference/authentication
- Chat completion: https://numes.ai/docs/api-reference/chat/create-chat-completion
- Parameters: https://numes.ai/docs/api-reference/parameters
- Model catalogue: https://numes.ai/docs/api-reference/models/list-models
- Model IDs and endpoint discovery: https://numes.ai/docs/models
- OpenRouter compatibility notes: https://numes.ai/docs/api-reference/compatibility

Relevant contract details:

- API base URL: https://api.numes.ai/api/v1
- Inference credential: Authorization: Bearer <sk-...>
- Chat route: POST /chat/completions
- Model discovery: GET /models
- Model identifiers use canonical author/model names.
- Reasoning effort is expressed as reasoning.effort; the integration requests max.
- Session stickiness is supported through body session_id or X-Session-Id, with the body value taking precedence.
- Numes streams Server-Sent Events and may send a final usage chunk with an empty choices array. SSE comment lines must be ignored.
- Numes follows OpenAI Chat Completions / OpenRouter request and response conventions, with Numes-specific validation and additive metadata.

## Changes made

| Area | Implementation |
|---|---|
| Upstream target | Replaced OpenCode origin/path with Numes API origin and /api/v1/chat/completions |
| Credentials | The client Numes inference key is forwarded as Authorization: Bearer; relay access token is never forwarded |
| Model selection | Requires NUMES_MODEL to contain a canonical Numes author/model identifier; no upstream model is guessed |
| Model discovery | Proxies GET /models with the client's inference key and adapts Numes models to Anthropic list/detail responses |
| Request translation | Added api/numes-adapter.js to translate Anthropic system/messages/tools/tool-choice/sampling/structured-output fields to Numes Chat Completions |
| Multimodal inputs | Maps text, supported image blocks, PDF document blocks, and base64 audio blocks to OpenAI-compatible content parts |
| Tool interactions | Converts assistant tool_use blocks and user tool_result blocks to OpenAI function calls and tool messages |
| Reasoning | Forces reasoning.effort=max and does not forward previous thinking blocks as conversation content |
| Response translation | Converts Numes Chat Completion JSON, usage, finish reasons and tool calls into Anthropic Message responses |
| Streaming | Parses SSE incrementally and emits Anthropic Messages SSE; handles text, tool-call fragments, [DONE], and terminal usage-only chunks |
| Reasoning privacy | Numes reasoning deltas and reasoning fields are not emitted in the Anthropic response |
| Session affinity | Preserves a supplied session_id or supported session header, with Claude metadata UUID as a fallback and X-Session-Id upstream |
| Error mapping | Converts Numes HTTP errors to Anthropic-shaped error envelopes; keeps Retry-After and request IDs where available |
| Test coverage | Replaced obsolete OpenCode-specific tests with offline mocked-Numes gateway tests |
| Documentation | Updated README setup, deployment, endpoint and compatibility guidance |

## Configuration required

Set the Vercel environment variable:

~~~text
NUMES_MODEL=author/model
~~~

Choose a model ID returned by Numes GET /api/v1/models. The gateway intentionally does not select an arbitrary default.

Before deployment, rotate ACCESS_HEADER_VALUE in api/gateway.js to a new 64-character hexadecimal relay token and configure the same value as the Claude Code custom header x-relay-access.

The Claude Code API key must be a Numes inference key (sk-...). Management keys are not valid for inference routes.

## Validation status

The following checks are represented by the repository's offline test suite:

- Relay authentication and route gating
- Numes model catalogue and model-detail translation
- Anthropic-to-Numes request translation and the forced maximum reasoning effort
- Tool-call and tool-result conversion
- Image and PDF content conversion
- Non-streaming Numes response translation
- Numes SSE to Anthropic SSE translation, including empty choices usage chunks
- Suppression of reasoning output
- Numes 401 and 429 error mapping
- Missing NUMES_MODEL and invalid request content handling
- Warm-up and local token-count fallback routes

The tests use mocked Numes responses and do not spend credits.

**Execution limitation:** Tests and Node syntax checks have not been executed in this session because the available GitHub connector can write repository files but does not provide a checked-out local working tree or a Node.js shell in which to run npm test. The changes must therefore be treated as implemented but not locally verified.

## Remaining live verification

After configuring NUMES_MODEL and rotating the relay token:

1. Run npm test and npm run check using Node.js 26.
2. Deploy a Vercel Preview.
3. Call GET /api/v1/models with the configured Numes inference key.
4. Send a non-streaming Claude Messages request and verify the Numes model selected in the request.
5. Send a streaming request and verify Anthropic events, tool-call streaming, and final usage.
6. Verify session affinity across two turns and confirm that reasoning text is not present in the client response.
7. Test a real tool cycle and multimodal input using a model whose Numes catalogue advertises the relevant input capabilities.
8. Promote to Production only after those checks pass.

Do not claim live-provider or deployment verification based on the offline mocked tests.
