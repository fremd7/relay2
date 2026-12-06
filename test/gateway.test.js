import test from "node:test";
import assert from "node:assert/strict";
import { createGateway } from "../api/gateway.js";

const ACCESS_TOKEN = "a".repeat(64);
const API_KEY = "sk-test_numes_inference_key";
const MODEL = "deepseek/deepseek-v4.1-flash:free";
const SESSION = "session-12345";
const BASE = "https://gateway.test";
const AUTH = {
  "x-relay-access": ACCESS_TOKEN,
  authorization: `Bearer ${API_KEY}`,
  "content-type": "application/json",
};

function makeGateway(fetchImpl) {
  return createGateway({ accessToken: ACCESS_TOKEN, fetchImpl, logFn: () => {} });
}
function request(path, { method = "POST", headers = {}, body } = {}) {
  return new Request(BASE + path, {
    method,
    headers: {
      "x-relay-access": ACCESS_TOKEN,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
function withModel(callback) {
  const prior = process.env.NUMES_MODEL;
  delete process.env.NUMES_MODEL;
  return Promise.resolve().then(callback).finally(() => {
    if (prior === undefined) delete process.env.NUMES_MODEL;
    else process.env.NUMES_MODEL = prior;
  });
}
function numesModel(overrides = {}) {
  return {
    id: MODEL,
    canonical_slug: MODEL,
    name: "GPT Luna",
    created: 1785000000,
    context_length: 131072,
    maximum_output_length: 32768,
    architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
    supported_parameters: ["max_tokens", "reasoning", "tools", "tool_choice", "response_format"],
    supported_efforts: ["low", "medium", "high", "max"],
    ...overrides,
  };
}

test("relay access gate runs before routing or upstream work", async () => {
  let calls = 0;
  const handler = makeGateway(async () => { calls += 1; return Response.json({}); });
  const denied = await handler(new Request(BASE + "/v1/models"));
  assert.equal(denied.status, 403);
  const alsoDenied = await handler(new Request(BASE + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
    body: "{}",
  }));
  assert.equal(alsoDenied.status, 403);
  assert.equal(calls, 0);
});

test("GET /v1/models preserves the original Claude Code aliases without calling Numes", async () => {
  let upstreamCalls = 0;
  const handler = makeGateway(async () => {
    upstreamCalls += 1;
    return Response.json({ data: [] });
  });
  const response = await handler(request("/api/v1/models", { method: "GET" }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const result = await response.json();
  assert.deepEqual(result.data.map((model) => model.id), [
    "claude-fable-5-2",
    "claude-sonnet-5-5",
    "claude-opus-5-5",
  ]);
  assert.deepEqual(result.data.map((model) => model.display_name), [
    "Claude Fable 5.2",
    "Claude Sonnet 5.5",
    "Claude Opus 5.5",
  ]);
  assert.equal(result.first_id, "claude-fable-5-2");
  assert.equal(result.last_id, "claude-opus-5-5");
  assert.equal(result.has_more, false);
  assert.equal(upstreamCalls, 0, "the alias catalogue is local and stable");
});

test("GET /v1/models/{id} resolves the original aliases and unknown names return 404", async () => {
  const handler = makeGateway(async () => {
    throw new Error("model catalogue requests must not reach Numes");
  });
  for (const [id, displayName] of [
    ["claude-fable-5-2", "Claude Fable 5.2"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claude-opus-5-5", "Claude Opus 5.5"],
  ]) {
    const response = await handler(request("/v1/models/" + id, { method: "GET" }));
    assert.equal(response.status, 200);
    const model = await response.json();
    assert.equal(model.id, id);
    assert.equal(model.display_name, displayName);
  }
  const missing = await handler(request("/v1/models/not-a-model", { method: "GET" }));
  assert.equal(missing.status, 404);
});

test("Anthropic Messages converts to Numes Chat Completions and converts the JSON response back", async () => withModel(async () => {
  let seenUrl;
  let seenInit;
  const handler = makeGateway(async (url, init) => {
    seenUrl = String(url);
    seenInit = init;
    return Response.json({
      id: "chatcmpl_test",
      model: MODEL,
      choices: [{
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: "Hello from Numes." },
      }],
      usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
    });
  });
  const response = await handler(request("/api/v1/messages", {
    headers: {
      ...AUTH,
      "x-claude-code-session-id": SESSION,
      "anthropic-version": "2023-06-01",
    },
    body: {
      model: "claude-sonnet-5-5",
      max_tokens: 100,
      system: "You are helpful.",
      messages: [{ role: "user", content: "Say hello." }],
      thinking: { type: "disabled", budget_tokens: 64 },
      output_config: { effort: "low" },
      tools: [{
        name: "lookup",
        description: "Look something up",
        input_schema: { type: "object", properties: { query: { type: "string" } } },
      }],
      tool_choice: { type: "auto" },
    },
  }));
  assert.equal(response.status, 200);
  assert.equal(seenUrl, "https://api.numes.ai/api/v1/chat/completions");
  const headers = new Headers(seenInit.headers);
  assert.equal(headers.get("authorization"), `Bearer ${API_KEY}`);
  assert.equal(headers.get("x-session-id"), SESSION);
  assert.equal(headers.get("anthropic-version"), null);
  assert.equal(headers.get("x-relay-access"), null);
  const sent = JSON.parse(seenInit.body);
  assert.equal(sent.model, MODEL);
  assert.equal(sent.reasoning.effort, "max");
  assert.equal(sent.session_id, SESSION);
  assert.deepEqual(sent.messages, [
    { role: "system", content: "You are helpful." },
    { role: "user", content: "Say hello." },
  ]);
  assert.equal(sent.tools[0].type, "function");
  assert.equal(sent.tools[0].function.name, "lookup");
  assert.equal(sent.tools[0].function.parameters.type, "object");
  assert.equal(sent.tool_choice, "auto");
  assert.equal(sent.stream, false);
  assert.equal(sent.thinking, undefined);

  const translated = await response.json();
  assert.equal(translated.id, "msg_chatcmpl_test");
  assert.equal(translated.model, "claude-sonnet-5-5");
  assert.equal(translated.type, "message");
  assert.deepEqual(translated.content, [{ type: "text", text: "Hello from Numes." }]);
  assert.equal(translated.stop_reason, "end_turn");
  assert.deepEqual(translated.usage, { input_tokens: 12, output_tokens: 7 });
}));

test("assistant tool calls and user tool results map to OpenAI roles and back", async () => withModel(async () => {
  let sent;
  const handler = makeGateway(async (_url, init) => {
    sent = JSON.parse(init.body);
    return Response.json({
      id: "tool-call",
      model: MODEL,
      choices: [{
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_1",
            type: "function",
            function: { name: "lookup", arguments: "{\"query\":\"weather\"}" },
          }],
        },
      }],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    });
  });
  const response = await handler(request("/v1/messages", {
    headers: AUTH,
    body: {
      model: "claude-opus-5-5",
      max_tokens: 100,
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "call_previous", name: "lookup", input: { query: "first" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_previous", content: "done" }] },
        { role: "user", content: "Next." },
      ],
      tools: [{ name: "lookup", input_schema: { type: "object" } }],
      tool_choice: { type: "any" },
    },
  }));
  assert.equal(response.status, 200);
  assert.equal(sent.messages[0].tool_calls[0].function.arguments, "{\"query\":\"first\"}");
  assert.deepEqual(sent.messages[1], { role: "tool", tool_call_id: "call_previous", content: "done" });
  assert.equal(sent.messages[2].role, "user");
  assert.equal(sent.tool_choice, "required");
  const body = await response.json();
  assert.equal(body.stop_reason, "tool_use");
  assert.deepEqual(body.content[0], {
    type: "tool_use", id: "call_1", name: "lookup", input: { query: "weather" },
  });
}));

test("valid Numes conversation roles system, developer, user, assistant, and tool are preserved", async () => withModel(async () => {
  let sent;
  const handler = makeGateway(async (_url, init) => {
    sent = JSON.parse(init.body);
    return Response.json({
      id: "role-compatibility",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  });
  const response = await handler(request("/v1/messages", {
    headers: AUTH,
    body: {
      model: "claude-sonnet-5-5",
      max_tokens: 32,
      messages: [
        { role: "system", content: "System instruction." },
        { role: "developer", content: "Developer instruction." },
        { role: "user", content: "Run the tool." },
        { role: "assistant", content: [{ type: "tool_use", id: "call_compat", name: "lookup", input: { q: "x" } }] },
        { role: "tool", tool_call_id: "call_compat", name: "lookup", content: "Tool result." },
      ],
    },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(sent.messages, [
    { role: "system", content: "System instruction." },
    { role: "developer", content: "Developer instruction." },
    { role: "user", content: "Run the tool." },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_compat", type: "function", function: { name: "lookup", arguments: JSON.stringify({ q: "x" }) } }],
    },
    { role: "tool", tool_call_id: "call_compat", content: "Tool result.", name: "lookup" },
  ]);
}));

test("image and PDF blocks map to Numes OpenAI-compatible content parts", async () => withModel(async () => {
  let sent;
  const handler = makeGateway(async (_url, init) => {
    sent = JSON.parse(init.body);
    return Response.json({
      id: "multimodal",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Read." } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  });
  const response = await handler(request("/v1/messages", {
    headers: AUTH,
    body: {
      model: MODEL,
      max_tokens: 10,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "Inspect these." },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
          { type: "document", title: "notes.pdf", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0x" } },
        ],
      }],
    },
  }));
  assert.equal(response.status, 200);
  assert.equal(sent.messages[0].content[0].type, "text");
  assert.equal(sent.messages[0].content[1].type, "image_url");
  assert.match(sent.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
  assert.equal(sent.messages[0].content[2].type, "file");
  assert.equal(sent.messages[0].content[2].file.filename, "notes.pdf");
  assert.match(sent.messages[0].content[2].file.file_data, /^data:application\/pdf;base64,/);
}));

test("streaming Numes SSE becomes Anthropic Messages SSE; reasoning deltas are not exposed", async () => withModel(async () => {
  const chunks = [
    { id: "stream-1", choices: [{ delta: { role: "assistant", reasoning: "private reasoning" }, finish_reason: null }] },
    { id: "stream-1", choices: [{ delta: { content: "Hello" }, finish_reason: null }] },
    { id: "stream-1", choices: [{ delta: {}, finish_reason: "stop" }] },
    { id: "stream-1", choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } },
  ];
  const encoder = new TextEncoder();
  const source = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode("data: " + JSON.stringify(chunk) + "\n\n"));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  const handler = makeGateway(async () => new Response(source, {
    headers: { "content-type": "text/event-stream" },
  }));
  const response = await handler(request("/v1/messages", {
    headers: AUTH,
    body: { model: "claude-sonnet-5-5", max_tokens: 20, stream: true, messages: [{ role: "user", content: "Hi" }] },
  }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const text = await response.text();
  assert.match(text, /event: message_start/);
  assert.match(text, /event: content_block_delta/);
  assert.match(text, /"text":"Hello"/);
  assert.match(text, /event: message_delta/);
  assert.match(text, /event: message_stop/);
  assert.doesNotMatch(text, /private reasoning|thinking_delta/);
  assert.match(text, /"input_tokens":5/);
}));

test("Numes 401 and 429 errors become Anthropic error envelopes without leaking credentials", async () => {
  const unauthorized = makeGateway(async () => Response.json(
    { error: { code: 401, message: "private credential detail", metadata: { error_type: "invalid_credentials" } } },
    { status: 401 },
  ));
  const denied = await withModel(() => unauthorized(request("/v1/messages", {
    headers: AUTH,
    body: { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "Hi" }] },
  })));
  assert.equal(denied.status, 401);
  const deniedText = await denied.text();
  assert.match(deniedText, /Numes rejected the API key/);
  assert.doesNotMatch(deniedText, new RegExp(API_KEY));

  const limited = makeGateway(async () => Response.json(
    { error: { code: 429, message: "Rate limited" } },
    { status: 429, headers: { "retry-after": "5" } },
  ));
  const limitedResponse = await withModel(() => limited(request("/v1/messages", {
    headers: AUTH,
    body: { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "Hi" }] },
  })));
  assert.equal(limitedResponse.status, 429);
  assert.equal(limitedResponse.headers.get("retry-after"), "5");
  assert.equal((await limitedResponse.json()).error.type, "rate_limit_error");
});

test("claude-fable-5-2 routes to the fixed Numes free model without NUMES_MODEL configuration", async () => withModel(async () => {
  let sent;
  const handler = makeGateway(async (_url, init) => {
    sent = JSON.parse(init.body);
    return Response.json({
      id: "fable-default",
      model: MODEL,
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  });
  const response = await handler(request("/v1/messages", {
    headers: AUTH,
    body: {
      model: "claude-fable-5-2",
      max_tokens: 10,
      messages: [{ role: "user", content: "Hi" }],
    },
  }));
  assert.equal(response.status, 200);
  assert.equal(sent.model, "deepseek/deepseek-v4.1-flash:free");
  assert.equal((await response.json()).model, "claude-fable-5-2");
}));

test("unsupported Anthropic request blocks fail clearly before calling Numes", async () => withModel(async () => {
  let calls = 0;
  const handler = makeGateway(async () => { calls += 1; return Response.json({}); });
  const invalid = await handler(request("/v1/messages", {
    headers: AUTH,
    body: {
      model: "claude-sonnet-5-5",
      messages: [{ role: "user", content: [{ type: "video" }] }],
    },
  }));
  assert.equal(invalid.status, 400);
  assert.equal(calls, 0);
}));

test("count_tokens remains an explicit local 404; warm-up remains HEAD-only", async () => {
  const handler = makeGateway(async () => { throw new Error("should not be called"); });
  const count = await handler(request("/api/v1/messages/count_tokens", { headers: { "x-relay-access": ACCESS_TOKEN } }));
  assert.equal(count.status, 404);
  const warmup = await handler(request("/api/hello", { method: "HEAD" }));
  assert.equal(warmup.status, 200);
  const wrong = await handler(request("/api/hello", { method: "GET" }));
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "HEAD");
});

test("all legacy Claude aliases map to the fixed Numes model and remain unchanged in Anthropic responses", async () => withModel(async () => {
  const calls = [];
  const handler = makeGateway(async (_url, init) => {
    const sent = JSON.parse(init.body);
    calls.push(sent.model);
    return Response.json({
      id: "alias-map",
      model: MODEL,
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  });
  const aliases = ["claude-fable-5-2", "claude-sonnet-5-5", "claude-opus-5-5"];
  for (const alias of aliases) {
    const response = await handler(request("/v1/messages", {
      headers: AUTH,
      body: { model: alias, max_tokens: 10, messages: [{ role: "user", content: "Hi" }] },
    }));
    assert.equal(response.status, 200);
    const translated = await response.json();
    assert.equal(translated.model, alias, "the Anthropic response echoes the caller's alias");
  }
  assert.deepEqual(calls, [MODEL, MODEL, MODEL], "all original aliases map to DeepSeek V4.1 Flash free upstream");
}));
