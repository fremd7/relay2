import test from "node:test";
import assert from "node:assert/strict";
import { createGateway } from "../api/gateway.js";

const ACCESS_TOKEN = "a".repeat(64);
const API_KEY = "sk_test_numes_inference_key";
const MODEL = "openai/gpt-6-luna";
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
  process.env.NUMES_MODEL = MODEL;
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

test("GET /v1/models proxies the authenticated Numes catalogue and maps it to Anthropic models", async () => {
  let seenUrl;
  let seenHeaders;
  const handler = makeGateway(async (url, init) => {
    seenUrl = String(url);
    seenHeaders = new Headers(init.headers);
    return Response.json({ data: [numesModel()] });
  });
  const response = await handler(request("/api/v1/models", { method: "GET", headers: { authorization: `Bearer ${API_KEY}` } }));
  assert.equal(response.status, 200);
  assert.equal(seenUrl, "https://api.numes.ai/api/v1/models");
  assert.equal(seenHeaders.get("authorization"), `Bearer ${API_KEY}`);
  const result = await response.json();
  assert.equal(result.data.length, 1);
  assert.equal(result.data[0].id, MODEL);
  assert.equal(result.data[0].display_name, "GPT Luna");
  assert.equal(result.data[0].max_input_tokens, 131072);
  assert.equal(result.data[0].max_tokens, 32768);
  assert.equal(result.data[0].capabilities.image_input.supported, true);
  assert.equal(result.first_id, MODEL);
});

test("GET /v1/models/{id} returns a requested canonical Numes model only", async () => {
  const handler = makeGateway(async () => Response.json({ data: [numesModel()] }));
  const response = await handler(request("/v1/models/" + MODEL, {
    method: "GET",
    headers: { authorization: `Bearer ${API_KEY}` },
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, MODEL);
  const missing = await handler(request("/v1/models/other/model", {
    method: "GET",
    headers: { authorization: `Bearer ${API_KEY}` },
  }));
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

test("missing NUMES_MODEL and unsupported request blocks fail clearly before upstream calls", async () => {
  const prior = process.env.NUMES_MODEL;
  delete process.env.NUMES_MODEL;
  let calls = 0;
  const handler = makeGateway(async () => { calls += 1; return Response.json({}); });
  const missing = await handler(request("/v1/messages", {
    headers: AUTH,
    body: { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "Hi" }] },
  }));
  assert.equal(missing.status, 400);
  assert.match((await missing.text()), /NUMES_MODEL/);
  if (prior !== undefined) process.env.NUMES_MODEL = prior;

  await withModel(async () => {
    const invalid = await handler(request("/v1/messages", {
      headers: AUTH,
      body: { model: "claude-sonnet-5-5", messages: [{ role: "user", content: [{ type: "video" }] }] },
    }));
    assert.equal(invalid.status, 400);
  });
  assert.equal(calls, 0);
});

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
