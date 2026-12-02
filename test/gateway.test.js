import test from "node:test";
import assert from "node:assert/strict";
import { createGateway } from "../api/gateway.js";

const ACCESS_TOKEN = "a".repeat(64);
const GO_KEY = "oc_sk_test_key_123456789";
const SESSION_ID = "123e4567-e89b-12d3-a456-426614174000";
const encoder = new TextEncoder();

function gatewayWith(fetchImpl = async () => new Response("unexpected", { status: 500 })) {
  return createGateway({
    accessToken: ACCESS_TOKEN,
    fetchImpl,
    logFn: () => {},
  });
}

function authHeaders(extra = {}) {
  return {
    "x-relay-access": ACCESS_TOKEN,
    ...extra,
  };
}

function rewrittenUrl(path, query = "") {
  const encodedPath = encodeURIComponent(path);
  return `https://gateway.test/api/gateway?__gateway_path=${encodedPath}${query ? `&${query}` : ""}`;
}

test("GET /v1/models is protected and returns the static Claude-compatible catalog", async () => {
  const handler = gatewayWith();
  const response = await handler(new Request(rewrittenUrl("/api/v1/models"), {
    headers: authHeaders(),
  }));

  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal(response.headers.get("vercel-cdn-cache-control"), "no-store");

  const payload = await response.json();
  assert.equal(payload.data.length, 3);
  assert.equal(payload.data[0].id, "claude-fable-5-2");
  assert.equal(payload.data[1].id, "claude-sonnet-5-5");
  assert.equal(payload.data[2].id, "claude-opus-5-5");
  assert.equal(payload.data[0].capabilities.effort.supported, true);
  assert.equal(payload.data[0].capabilities.effort.max.supported, true);
});

test("GET /v1/models/{id} returns one model and unknown IDs return 404", async () => {
  const handler = gatewayWith();
  const good = await handler(new Request(rewrittenUrl("/api/v1/models/claude-sonnet-5-5"), {
    headers: authHeaders(),
  }));
  assert.equal(good.status, 200);
  assert.equal((await good.json()).id, "claude-sonnet-5-5");

  const missing = await handler(new Request(rewrittenUrl("/api/v1/models/not-a-model"), {
    headers: authHeaders(),
  }));
  assert.equal(missing.status, 404);
});

test("the source-code placeholder is rejected until replaced with a 64-character hex token", async () => {
  let upstreamCalls = 0;
  const handler = createGateway({
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response("unexpected");
    },
    logFn: () => {},
  });

  const response = await handler(new Request(rewrittenUrl("/api/v1/models"), {
    headers: { "x-relay-access": "REPLACE_WITH_A_NEW_64_CHARACTER_HEX_TOKEN" },
  }));

  assert.equal(response.status, 403);
  assert.equal(upstreamCalls, 0);
});

test("relay authentication runs before routing and rejects missing or invalid tokens", async () => {
  const handler = gatewayWith();
  const missing = await handler(new Request("https://gateway.test/api/v1/models"));
  const invalid = await handler(new Request("https://gateway.test/api/v1/models", {
    headers: { "x-relay-access": "wrong" },
  }));

  assert.equal(missing.status, 403);
  assert.equal(invalid.status, 403);
});

test("relay authentication rejects before malformed JSON is parsed", async () => {
  const handler = gatewayWith();
  const response = await handler(new Request(rewrittenUrl("/api/v1/messages"), {
    method: "POST",
    headers: {
      "x-relay-access": "invalid",
      "content-type": "application/json",
    },
    body: "{not-json",
  }));
  assert.equal(response.status, 403);
});

test("messages requests force DeepSeek max reasoning and fixed model while preserving SSE streaming", async () => {
  let capturedUrl;
  let capturedInit;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("event: message_start\ndata: {\"type\":\"message_start\"}\n\n"));
      controller.enqueue(encoder.encode("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"));
      controller.close();
    },
  });

  const handler = gatewayWith(async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "retry-after": "2",
        "anthropic-ratelimit-requests-limit": "100",
        "content-length": "999",
      },
    });
  });

  const body = {
    model: "claude-sonnet-5-5",
    max_tokens: 4096,
    messages: [{ role: "user", content: "Say hello." }],
    thinking: { type: "disabled", budget_tokens: 128 },
    output_config: { effort: "low", format: { type: "json_schema" } },
    provider: { order: ["some-other-provider"] },
    route: "some-other-route",
    metadata: {
      user_id: `user_abc_account__session_${SESSION_ID}`,
      trace_label: "keep-this-non-identity-metadata",
    },
  };

  const response = await handler(new Request(
    rewrittenUrl("/api/v1/messages", "beta=files-api-2025-04-14"),
    {
      method: "POST",
      headers: authHeaders({
        authorization: `Bearer ${GO_KEY}`,
        "content-type": "application/json",
        accept: "text/event-stream",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "files-api-2025-04-14",
        "x-claude-code-session-id": SESSION_ID,
        "user-agent": "client-supplied-agent/0.0",
      }),
      body: JSON.stringify(body),
    },
  ));

  assert.equal(response.status, 200);
  assert.equal(response.body, stream, "the upstream ReadableStream is passed through directly");
  assert.match(response.headers.get("content-type"), /^text\/event-stream/i);
  assert.match(response.headers.get("cache-control"), /no-transform/);
  assert.equal(response.headers.get("content-length"), null);
  assert.equal(response.headers.get("anthropic-ratelimit-requests-limit"), "100");
  assert.equal(response.headers.get("retry-after"), "2");

  assert.equal(capturedUrl.origin, "https://opencode.ai");
  assert.equal(capturedUrl.pathname, "/inference/go/anthropic/v1/messages");
  assert.equal(capturedUrl.searchParams.get("beta"), "files-api-2025-04-14");
  assert.equal(capturedInit.method, "POST");
  assert.equal(capturedInit.cache, "no-store");
  assert.equal(capturedInit.redirect, "manual");

  const upstreamHeaders = new Headers(capturedInit.headers);
  assert.equal(upstreamHeaders.get("authorization"), `Bearer ${GO_KEY}`);
  assert.equal(upstreamHeaders.get("user-agent"), "claude-cli/2.1.332 (external, cli)");
  assert.equal(upstreamHeaders.get("x-opencode-session"), SESSION_ID);
  assert.equal(upstreamHeaders.get("x-claude-code-session-id"), SESSION_ID);
  assert.equal(upstreamHeaders.get("anthropic-version"), "2023-06-01");
  assert.equal(upstreamHeaders.get("anthropic-beta"), "files-api-2025-04-14");
  assert.equal(upstreamHeaders.get("x-relay-access"), null);
  assert.equal(upstreamHeaders.get("x-api-key"), null);

  const forwardedBody = JSON.parse(capturedInit.body);
  assert.equal(forwardedBody.model, "deepseek-v4.1-flash");
  assert.equal(forwardedBody.thinking.type, "enabled");
  assert.equal(forwardedBody.output_config.effort, "max");
  assert.deepEqual(forwardedBody.output_config.format, { type: "json_schema" });
  assert.equal("provider" in forwardedBody, false);
  assert.equal("route" in forwardedBody, false);
  assert.equal("user_id" in forwardedBody.metadata, false);
  assert.equal(forwardedBody.metadata.trace_label, "keep-this-non-identity-metadata");

  const streamedText = await response.text();
  assert.match(streamedText, /message_start/);
  assert.match(streamedText, /message_stop/);
});

test("metadata session UUID is used as the OpenCode session fallback", async () => {
  let capturedHeaders;
  const handler = gatewayWith(async (_url, init) => {
    capturedHeaders = new Headers(init.headers);
    return new Response("ok", { status: 200 });
  });

  const response = await handler(new Request(rewrittenUrl("/api/v1/messages"), {
    method: "POST",
    headers: authHeaders({
      authorization: `Bearer ${GO_KEY}`,
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      messages: [{ role: "user", content: "test" }],
      metadata: { user_id: `user_abc_account__session_${SESSION_ID}` },
    }),
  }));

  assert.equal(response.status, 200);
  assert.equal(capturedHeaders.get("x-opencode-session"), SESSION_ID);
  assert.equal(capturedHeaders.get("x-claude-code-session-id"), null);
});

test("a missing client session receives a valid OpenCode session ID fallback", async () => {
  let capturedHeaders;
  const handler = gatewayWith(async (_url, init) => {
    capturedHeaders = new Headers(init.headers);
    return new Response("ok", { status: 200 });
  });

  const response = await handler(new Request(rewrittenUrl("/api/v1/messages"), {
    method: "POST",
    headers: authHeaders({
      authorization: `Bearer ${GO_KEY}`,
      "content-type": "application/json",
    }),
    body: JSON.stringify({ messages: [{ role: "user", content: "test" }] }),
  }));

  assert.equal(response.status, 200);
  assert.match(capturedHeaders.get("x-opencode-session"), /^ses_[0-9a-f-]{36}$/i);
});

test("x-api-key is accepted as the client OpenCode Go key when Authorization is absent", async () => {
  let forwardedAuthorization;
  const handler = gatewayWith(async (_url, init) => {
    forwardedAuthorization = new Headers(init.headers).get("authorization");
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const response = await handler(new Request(rewrittenUrl("/v1/messages"), {
    method: "POST",
    headers: authHeaders({
      "x-api-key": GO_KEY,
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      model: "any-client-model-name",
      max_tokens: 100,
      messages: [{ role: "user", content: "test" }],
    }),
  }));

  assert.equal(response.status, 200);
  assert.equal(forwardedAuthorization, `Bearer ${GO_KEY}`);
});

test("upstream 401 becomes an Anthropic-shaped authentication error without leaking the key", async () => {
  const handler = gatewayWith(async () => new Response(
    JSON.stringify({ error: "private upstream detail" }),
    { status: 401, headers: { "content-type": "application/json" } },
  ));

  const response = await handler(new Request(rewrittenUrl("/api/v1/messages"), {
    method: "POST",
    headers: authHeaders({
      authorization: `Bearer ${GO_KEY}`,
      "content-type": "application/json",
    }),
    body: JSON.stringify({ messages: [{ role: "user", content: "test" }] }),
  }));

  assert.equal(response.status, 401);
  const text = await response.text();
  assert.match(text, /OpenCode rejected the API key/);
  assert.equal(text.includes(GO_KEY), false);
  assert.equal(text.includes("private upstream detail"), false);
});

test("client cancellation aborts the upstream fetch and returns 499", async () => {
  const handler = gatewayWith((_url, init) => new Promise((_resolve, reject) => {
    if (init.signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    init.signal.addEventListener("abort", () => {
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  }));

  const controller = new AbortController();
  const responsePromise = handler(new Request(rewrittenUrl("/api/v1/messages"), {
    method: "POST",
    signal: controller.signal,
    headers: authHeaders({
      authorization: `Bearer ${GO_KEY}`,
      "content-type": "application/json",
    }),
    body: JSON.stringify({ messages: [{ role: "user", content: "test" }] }),
  }));

  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const response = await responsePromise;
  assert.equal(response.status, 499);
});

test("optional token-count endpoint remains a local 404 and warm-up remains HEAD-only", async () => {
  const handler = gatewayWith();
  const count = await handler(new Request(rewrittenUrl("/api/v1/messages/count_tokens"), {
    method: "POST",
    headers: authHeaders(),
  }));
  assert.equal(count.status, 404);

  const warmup = await handler(new Request(rewrittenUrl("/api/hello"), {
    method: "HEAD",
    headers: authHeaders(),
  }));
  assert.equal(warmup.status, 200);

  const wrongMethod = await handler(new Request(rewrittenUrl("/api/hello"), {
    method: "GET",
    headers: authHeaders(),
  }));
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "HEAD");
});

test("direct /api paths work without the Vercel rewrite query parameter", async () => {
  const handler = gatewayWith();
  const response = await handler(new Request("https://gateway.test/api/v1/models", {
    headers: authHeaders(),
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.length, 3);
});
