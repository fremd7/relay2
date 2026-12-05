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
- Model discovery: GET /models (used to inspect Numes models when choosing NUMES_MODEL; not proxied through the Claude-facing model catalogue)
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
| Model aliases | Preserves the exact existing local Claude Code aliases and display names: claude-fable-5-2 / Claude Fable 5.2, claude-sonnet-5-5 / Claude Sonnet 5.5, claude-opus-5-5 / Claude Opus 5.5. Model list/detail endpoints remain local and stable |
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

## Fixed model mapping

The gateway uses the Numes model:

~~~text
deepseek/deepseek-v4.1-flash:free
~~~

The existing Claude Code aliases remain unchanged in the local Anthropic model catalogue and in responses:

| Client model alias | Numes upstream model |
|---|---|
| claude-fable-5-2 | deepseek/deepseek-v4.1-flash:free |
| claude-sonnet-5-5 | deepseek/deepseek-v4.1-flash:free |
| claude-opus-5-5 | deepseek/deepseek-v4.1-flash:free |

No NUMES_MODEL environment variable is required. The :free qualifier is supported by Numes and routes only to zero-priced endpoints; it does not fall back to paid endpoints.

Before deployment, rotate ACCESS_HEADER_VALUE in api/gateway.js to a new 64-character hexadecimal relay token and configure the same value as the Claude Code custom header x-relay-access.

The Claude Code API key must be a Numes inference key (sk-...). Management keys are not valid for inference routes.

Before deployment, rotate ACCESS_HEADER_VALUE in api/gateway.js to a new 64-character hexadecimal relay token and configure the same value as the Claude Code custom header x-relay-access.

The Claude Code API key must be a Numes inference key (sk-...). Management keys are not valid for inference routes.

## Validation status

The following checks are represented by the repository's offline test suite:

- Relay authentication and route gating
- Stable original Claude alias catalogue and model-detail routes
- Mapping of every original Claude alias to the configured Numes model, with the original alias retained in the Anthropic response
- Anthropic-to-Numes request translation and the forced maximum reasoning effort
- Tool-call and tool-result conversion
- Image and PDF content conversion
- Non-streaming Numes response translation
- Numes SSE to Anthropic SSE translation, including empty choices usage chunks
- Suppression of reasoning output
- Numes 401 and 429 error mapping
- Default fixed DeepSeek free-model mapping without environment variables
- Invalid request content handling
- Warm-up and local token-count fallback routes

The tests use mocked Numes responses and do not spend credits.

**CI verification:** GitHub Actions on Node.js 26.13.1 ran the offline test suite and JavaScript syntax checks successfully after the alias-preservation change. The fixed DeepSeek free-model mapping has its own regression test and must also pass the latest run before being treated as verified.

## Remaining live verification

After rotating the relay token:

1. Run npm test and npm run check using Node.js 26.
2. Deploy a Vercel Preview.
3. Call GET /api/v1/models and verify that the exact original Claude alias IDs and display names are preserved.
4. Send a non-streaming Claude Messages request and verify the Numes model selected in the request.
5. Send a streaming request and verify Anthropic events, tool-call streaming, and final usage.
6. Verify session affinity across two turns and confirm that reasoning text is not present in the client response.
7. Test a real tool cycle and multimodal input using a model whose Numes catalogue advertises the relevant input capabilities.
8. Promote to Production only after those checks pass.

Do not claim live-provider or deployment verification based on the offline mocked tests.
