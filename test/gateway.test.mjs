// Offline tests: the gateway runs unmodified, global fetch is replaced by a fake upstream.
// They cover the access gate, client-supplied OpenCode Go key, /api routing, header policy, body rewriting,
// errors, streaming and the vercel.json <-> api/gateway.js layout (the "unused_function" deploy error).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import gateway from "../api/gateway.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const gatewaySrc = read("../api/gateway.js");
const constant = (name) => new RegExp(`const ${name}\\s*=\\s*"([^"]+)"`).exec(gatewaySrc)[1];
const ACCESS_NAME = constant("ACCESS_HEADER_NAME");
const ACCESS_VALUE = constant("ACCESS_HEADER_VALUE");
const UPKEY = "oc_sk_test_key_not_real"; // what the user types as "Gateway API key" in Claude Code
const BASE = "https://gw.example.vercel.app";
const realFetch = globalThis.fetch;
let calls; // captured upstream requests
let upstreamImpl;

beforeEach(() => {
  // The gateway must work with NO environment variables at all.
  delete process.env.OPENCODE_API_KEY;
  delete process.env.RELAY_ACCESS_TOKEN;
  delete process.env.MAX_REQUEST_BYTES;
  calls = [];
  upstreamImpl = () => Response.json({ id: "msg_1", type: "message", role: "assistant", content: [] });
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return upstreamImpl(url, init);
  };
  console.log = () => {}; // silence gateway logs during tests
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

// gate=false omits the access header; key=false omits the Authorization (upstream key) header.
const call = (path, { method = "POST", headers = {}, body, gate = true, key = true } = {}) =>
  gateway.fetch(
    new Request(`${BASE}${path}`, {
      method,
      headers: {
        ...(gate ? { [ACCESS_NAME]: ACCESS_VALUE } : {}),
        ...(key ? { authorization: `Bearer ${UPKEY}` } : {}),
        ...(body !== undefined && method !== "GET" ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

const validBody = {
  model: "claude-sonnet-5-5",
  max_tokens: 100,
  stream: false,
  system: [{ type: "text", text: "attr", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  tools: [{ name: "Bash", input_schema: { type: "object" } }],
  thinking: { type: "adaptive" },
  context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
  some_future_field: { nested: [1, 2, 3] },
};

/* ───────────── deploy layout ───────────── */

test("vercel.json: every `functions` pattern and the rewrite target match a real file (no unused_function error)", () => {
  const cfg = JSON.parse(read("../vercel.json"));
  for (const pattern of Object.keys(cfg.functions ?? {})) {
    assert.ok(!/[*?[\]{}]/.test(pattern), `literal pattern expected: ${pattern}`);
    assert.match(pattern, /^api\/.+\.(js|mjs|cjs|ts)$/);
    assert.ok(existsSync(new URL(`../${pattern}`, import.meta.url)), `${pattern} must exist`);
  }
  for (const { destination } of cfg.rewrites ?? []) {
    const found = ["js", "mjs", "cjs", "ts"].some((ext) => existsSync(new URL(`..${destination}.${ext}`, import.meta.url)));
    assert.ok(found, `rewrite destination ${destination} must be a file in api/`);
  }
  assert.ok(existsSync(new URL("../.gitignore", import.meta.url)), ".gitignore (not _gitignore) must exist");
});

/* ───────────── access gate ───────────── */

test("access gate: every route and method needs the custom header; an upstream key alone is not enough", async () => {
  const targets = [
    ["GET", "/"], ["GET", "/api"], ["GET", "/api/"], ["POST", "/api/v1/messages"], ["POST", "/v1/messages"],
    ["GET", "/api/v1/models"], ["GET", "/api/v1/models/claude-opus-5-5"], ["HEAD", "/api/hello"],
    ["GET", "/api/gateway"], ["GET", "/nope"],
  ];
  const bad = [
    {},
    { [ACCESS_NAME]: "" },
    { [ACCESS_NAME]: "wrong" },
    { [ACCESS_NAME]: `${ACCESS_VALUE}x` },
    { [ACCESS_NAME]: ACCESS_VALUE.slice(0, -1) },
    { [ACCESS_NAME]: ACCESS_VALUE.toUpperCase() },
    { "x-some-other-header": ACCESS_VALUE },
    { "x-api-key": ACCESS_VALUE },
    { authorization: `Bearer ${ACCESS_VALUE}` },
  ];
  for (const [method, path] of targets) {
    for (const headers of bad) {
      const res = await call(path, { method, gate: false, headers, body: method === "POST" ? validBody : undefined });
      assert.equal(res.status, 403, `${method} ${path} ${JSON.stringify(headers).slice(0, 40)}`);
      const text = await res.text();
      assert.equal(JSON.parse(text).error.type, "permission_error");
      assert.ok(!text.includes(ACCESS_NAME) && !text.includes(ACCESS_VALUE), "403 must not reveal the header");
    }
  }
  assert.equal(calls.length, 0, "nothing reaches the upstream without the header");
});

test("with the header: warm-up probe, models and messages work; unknown paths 404; wrong methods 405", async () => {
  const hello = await call("/api/hello", { method: "HEAD", key: false });
  assert.equal(hello.status, 200);
  assert.equal(await hello.text(), "");
  assert.equal((await call("/api/hello", { method: "GET", key: false })).status, 405);
  assert.equal((await call("/", { method: "GET", key: false })).status, 404);
  assert.equal((await call("/api", { method: "GET", key: false })).status, 404);
  assert.equal((await call("/api/v1/models", { method: "GET", key: false })).status, 200, "models need only the header");
  assert.equal((await call("/api/v1/messages", { body: validBody })).status, 200);
  assert.equal(calls.length, 1);
});

/* ───────────── upstream key supplied by the client ───────────── */

test("upstream key comes from the client: bearer, x-api-key, bearer wins, never cached between requests", async () => {
  await call("/api/v1/messages", { body: validBody, key: false, headers: { "x-api-key": "oc_sk_from_x_api_key" } });
  await call("/api/v1/messages", { body: validBody, key: false, headers: { authorization: "Bearer oc_sk_from_bearer" } });
  await call("/api/v1/messages", { body: validBody, headers: { "x-api-key": "oc_sk_secondary_ignored" } });
  const auth = calls.map((c) => new Headers(c.init.headers).get("authorization"));
  assert.deepEqual(auth, ["Bearer oc_sk_from_x_api_key", "Bearer oc_sk_from_bearer", `Bearer ${UPKEY}`]);
  assert.ok(!JSON.stringify(calls.map((c) => [...new Headers(c.init.headers)])).includes("secondary_ignored"));
});

test("missing or malformed client key → 401 authentication_error, upstream never called", async () => {
  for (const headers of [{}, { authorization: "Bearer " }, { authorization: "Bearer a b c" }, { authorization: "Basic abc123456" }, { "x-api-key": "short" }]) {
    const res = await call("/api/v1/messages", { body: validBody, key: false, headers });
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.equal((await res.json()).error.type, "authentication_error");
  }
  assert.equal(calls.length, 0);
});

/* ───────────── routing & URL mapping ───────────── */

test("/api/v1/messages → https://opencode.ai/inference/go/anthropic/v1/messages (fixed upstream); prefix optional", async () => {
  for (const p of ["/api/v1/messages", "/v1/messages", "/api/v1/messages/", "//api//v1//messages", "/api//v1/messages"]) {
    assert.equal((await call(p, { body: validBody })).status, 200, p);
  }
  assert.equal(calls.length, 5);
  for (const c of calls) assert.equal(c.url, "https://opencode.ai/inference/go/anthropic/v1/messages");
});

test("route/method validation and deliberate count_tokens handling", async () => {
  assert.equal((await call("/nope")).status, 404);
  assert.equal((await call("/api/api/v1/messages", { body: validBody })).status, 404);
  assert.equal((await call("/api/v1/chat/completions", { body: validBody })).status, 404);
  const wrong = await call("/api/v1/messages", { method: "GET" });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "POST");
  const ct = await call("/api/v1/messages/count_tokens", { body: validBody });
  assert.equal(ct.status, 404);
  assert.equal((await ct.json()).error.type, "not_found_error");
  assert.equal(calls.length, 0);
});

/* ───────────── inference: rewriting & headers ───────────── */

test("forces model, deletes provider, preserves every other field", async () => {
  const res = await call("/api/v1/messages?beta=true", {
    body: { ...validBody, provider: { order: ["openai"], allow_fallbacks: true }, models: ["anthropic/claude-x"], plugins: [{ id: "web" }] },
  });
  assert.equal(res.status, 200);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model, "deepseek-v4.1-flash");
  assert.equal("provider" in sent, false, "the OpenRouter-only provider object must be deleted");
  assert.equal(sent.models, undefined);
  assert.equal(sent.plugins, undefined);
  for (const key of ["system", "messages", "tools", "thinking", "context_management", "some_future_field", "max_tokens", "stream"]) {
    assert.deepEqual(sent[key], validBody[key], key);
  }
});

test("thinking: absent or null → disabled injected; explicit thinking untouched", async () => {
  await call("/api/v1/messages", { body: { ...validBody, thinking: undefined } }); // JSON.stringify drops undefined
  await call("/api/v1/messages", { body: { ...validBody, thinking: null } });
  await call("/api/v1/messages", { body: validBody });
  const [absent, nulled, explicit] = calls.map((c) => JSON.parse(c.init.body));
  assert.deepEqual(absent.thinking, { type: "disabled" });
  assert.deepEqual(nulled.thinking, { type: "disabled" });
  assert.deepEqual(explicit.thinking, { type: "adaptive" });
});

test("session headers: forwarded verbatim; x-opencode-session guaranteed (explicit wins, native id mirrored); other x-claude-code-* still stripped", async () => {
  await call("/api/v1/messages", {
    body: validBody,
    headers: { "x-claude-code-session-id": "sess-abc-123", "x-claude-code-agent-id": "agent-1", "x-opencode-session": "oc-sess-9" },
  });
  const h = new Headers(calls[0].init.headers);
  assert.equal(h.get("x-claude-code-session-id"), "sess-abc-123");
  assert.equal(h.get("x-opencode-session"), "oc-sess-9");
  assert.equal(h.get("x-claude-code-agent-id"), null);
  assert.ok(!JSON.stringify([...h]).includes("agent-1"));

  await call("/api/v1/messages", { body: validBody, headers: { "x-claude-code-session-id": "sess-def-456" } });
  const h2 = new Headers(calls[1].init.headers);
  assert.equal(h2.get("x-claude-code-session-id"), "sess-def-456");
  assert.equal(h2.get("x-opencode-session"), "sess-def-456", "mirrored: the upstream requires x-opencode-session");
});

test("no session headers and no metadata → a fresh random x-opencode-session per request; x-claude-code-* never invented", async () => {
  await call("/api/v1/messages", { body: validBody });
  await call("/api/v1/messages", { body: validBody });
  const [h1, h2] = calls.map((c) => new Headers(c.init.headers));
  assert.match(h1.get("x-opencode-session"), /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/, "the header Go requires is always present");
  assert.notEqual(h1.get("x-opencode-session"), h2.get("x-opencode-session"), "random ids are not cached between requests");
  assert.equal(h1.get("x-claude-code-session-id"), null);
});

test("upstream URL is fixed; only allowlisted query params are forwarded", async () => {
  await call("/api/v1/messages?beta=true&evil=1&beta=%3Cscript%3E", { body: validBody });
  assert.equal(calls[0].url, "https://opencode.ai/inference/go/anthropic/v1/messages?beta=true");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.cache, "no-store");
});

test("outbound headers: protocol kept verbatim, identity/infrastructure dropped, access header never forwarded", async () => {
  await call("/api/v1/messages", {
    body: validBody,
    headers: {
      "x-api-key": "oc_sk_secondary_ignored",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14,brand-new-beta-9999",
      accept: "application/json",
      "x-forwarded-for": "203.0.113.9",
      forwarded: "for=203.0.113.9",
      "x-real-ip": "203.0.113.9",
      "x-vercel-id": "iad1::abc",
      "x-vercel-ip-timezone": "Asia/Baku",
      "x-vercel-ip-country": "AZ",
      "x-claude-code-agent-id": "agent-1",
      "accept-language": "az-AZ",
      referer: "https://claude.ai",
      origin: "https://claude.ai",
      cookie: "a=b",
      "sec-ch-ua": "x",
      "cf-ray": "abc",
      traceparent: "00-abc-def-01",
      "x-stainless-os": "MacOS",
      "anthropic-workspace-id": "wrkspc_secret",
      "anthropic-organization-id": "org-secret",
      "anthropic-dangerous-direct-browser-access": "true",
    },
  });
  const h = new Headers(calls[0].init.headers);
  assert.equal(h.get("authorization"), `Bearer ${UPKEY}`);
  assert.equal(h.get("anthropic-version"), "2023-06-01");
  assert.equal(h.get("anthropic-beta"), "claude-code-20250219,interleaved-thinking-2025-05-14,brand-new-beta-9999");
  assert.deepEqual([...h.keys()].sort(), ["accept", "anthropic-beta", "anthropic-version", "authorization", "content-type", "user-agent", "x-opencode-session"]);
  assert.equal(h.get("user-agent"), "claude-cli/2.1.332 (external, cli)");
  assert.equal(h.get(ACCESS_NAME), null);
  assert.ok(!JSON.stringify([...h]).includes(ACCESS_VALUE), "access header value must never be forwarded");
});

test("body validation: bad JSON, non-object, missing messages, wrong content-type, oversize", async () => {
  assert.equal((await call("/api/v1/messages", { body: "{nope" })).status, 400);
  assert.equal((await call("/api/v1/messages", { body: "[1,2]" })).status, 400);
  assert.equal((await call("/api/v1/messages", { body: { model: "x" } })).status, 400);
  assert.equal((await call("/api/v1/messages", { body: JSON.stringify(validBody), headers: { "content-type": "text/plain" } })).status, 415);
  process.env.MAX_REQUEST_BYTES = "500";
  const big = await call("/api/v1/messages", { body: { ...validBody, pad: "x".repeat(2000) } });
  assert.equal(big.status, 413);
  assert.equal((await big.json()).error.type, "request_too_large");
  assert.equal(calls.length, 0);
});

test("streaming is relayed live, chunk by chunk, with SSE headers intact", async () => {
  const enc = new TextEncoder();
  let release;
  const gate = new Promise((r) => (release = r));
  upstreamImpl = () =>
    new Response(
      new ReadableStream({
        async start(c) {
          c.enqueue(enc.encode("event: message_start\ndata: {}\n\n"));
          await gate; // held open: proves the first event is delivered BEFORE upstream finishes
          c.enqueue(enc.encode("event: ping\ndata: {}\n\n"));
          c.enqueue(enc.encode("event: message_stop\ndata: {}\n\n"));
          c.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream", "x-vercel-id": "leak", "set-cookie": "s=1", "cf-ray": "x", "anthropic-ratelimit-unified-5h-utilization": "0.2" } },
    );
  const res = await call("/api/v1/messages", { body: { ...validBody, stream: true } });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.match(res.headers.get("cache-control"), /no-store/);
  assert.equal(res.headers.get("anthropic-ratelimit-unified-5h-utilization"), "0.2");
  for (const leaked of ["x-vercel-id", "set-cookie", "cf-ray"]) assert.equal(res.headers.get(leaked), null, leaked);
  const reader = res.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /message_start/);
  release();
  let rest = "";
  for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
  assert.match(rest, /ping[\s\S]*message_stop/); // order preserved, ping kept
});

test("client disconnect aborts the upstream request", async () => {
  let upstreamSignal;
  upstreamImpl = (_u, init) => {
    upstreamSignal = init.signal;
    return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const ac = new AbortController();
  const req = new Request(`${BASE}/api/v1/messages`, {
    method: "POST",
    headers: { [ACCESS_NAME]: ACCESS_VALUE, authorization: `Bearer ${UPKEY}`, "content-type": "application/json" },
    body: JSON.stringify(validBody),
    signal: ac.signal,
  });
  await gateway.fetch(req);
  ac.abort();
  assert.equal(upstreamSignal.aborted, true);
});

test("upstream errors: status/body preserved; 429 retry-after normalized; 401 → 401 invalid key; redirect → 502", async () => {
  upstreamImpl = () =>
    new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "output_config.effort: Extra inputs are not permitted" } }), {
      status: 400,
      headers: { "content-type": "application/json", "x-should-retry": "false" },
    });
  const bad = await call("/api/v1/messages", { body: validBody });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error.message, /Extra inputs are not permitted/);
  assert.equal(bad.headers.get("x-should-retry"), "false");

  upstreamImpl = () => new Response("{}", { status: 429, headers: { "content-type": "application/json", "retry-after": new Date(Date.now() + 30_000).toUTCString() } });
  const rl = await call("/api/v1/messages", { body: validBody });
  assert.equal(rl.status, 429);
  assert.match(rl.headers.get("retry-after"), /^\d+$/);

  upstreamImpl = () => new Response('{"error":{"message":"No auth credentials found","code":401}}', { status: 401, headers: { "content-type": "application/json" } });
  const auth = await call("/api/v1/messages", { body: validBody });
  assert.equal(auth.status, 401, "the user's own key was rejected: that is a client auth problem");
  const authText = await auth.text();
  assert.equal(JSON.parse(authText).error.type, "authentication_error");
  assert.ok(!authText.includes(UPKEY) && !authText.includes("No auth credentials"));

  upstreamImpl = () => new Response('{"error":{"message":"Insufficient credits","code":402}}', { status: 402, headers: { "content-type": "application/json" } });
  assert.equal((await call("/api/v1/messages", { body: validBody })).status, 402);

  upstreamImpl = () => new Response(null, { status: 302, headers: { location: "https://evil.example" } });
  assert.equal((await call("/api/v1/messages", { body: validBody })).status, 502);

  upstreamImpl = () => new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
  assert.equal((await call("/api/v1/messages", { body: validBody })).status, 503);
});

test("network failure → 502 without leaking details", async () => {
  upstreamImpl = () => {
    const e = new TypeError("fetch failed");
    e.cause = { code: "ENOTFOUND", hostname: "opencode.ai" };
    throw e;
  };
  const res = await call("/api/v1/messages", { body: validBody });
  const text = await res.text();
  assert.equal(res.status, 502);
  assert.ok(!/ENOTFOUND|opencode/i.test(text));
});

test("responses carry no-store and a gateway request id; logs contain no prompt text, key or access value", async () => {
  const lines = [];
  console.log = (l) => lines.push(l);
  const res = await call("/api/v1/messages", { body: { ...validBody, messages: [{ role: "user", content: "SECRET-PROMPT-TEXT" }] } });
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.ok(res.headers.get("x-gateway-request-id"));
  await call("/api/v1/messages", { gate: false, body: validBody }); // rejected request is logged too
  assert.equal(lines.length, 2);
  for (const l of lines) assert.ok(!l.includes("SECRET") && !l.includes(UPKEY) && !l.includes(ACCESS_VALUE));
});

/* ───────────── /api/v1/models: simulated Anthropic catalog ───────────── */

test("/api/v1/models: exactly Fable, Sonnet, Opus; local only; no real model/provider/upstream anywhere", async () => {
  const res = await call("/api/v1/models?limit=1000&after_id=x&evil=1", { method: "GET" });
  const text = await res.text();
  const list = JSON.parse(text);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(calls.length, 0, "must never reach the upstream");
  assert.deepEqual(list.data.map((m) => m.id), ["claude-fable-5-2", "claude-sonnet-5-5", "claude-opus-5-5"]);
  assert.deepEqual(list.data.map((m) => m.line), ["fable", "sonnet", "opus"]);
  assert.deepEqual(list.data.map((m) => m.display_name), ["Claude Fable 5.2", "Claude Sonnet 5.5", "Claude Opus 5.5"]);
  assert.equal(list.has_more, false);
  assert.equal(list.first_id, "claude-fable-5-2");
  assert.equal(list.last_id, "claude-opus-5-5");
  for (const m of list.data) {
    assert.equal(m.type, "model");
    assert.equal(m.lifecycle, "active");
    assert.equal(m.max_input_tokens, 1_000_000);
    assert.equal(m.max_tokens, 128_000);
    assert.match(m.created_at, /^\d{4}-\d\d-\d\dT00:00:00Z$/);
    assert.equal(typeof m.capabilities, "object");
  }
  assert.ok(!/glm|novita|openrouter|z-ai|deepseek|opencode|inference|flash/i.test(text), "catalog must not reveal the real route");
  assert.ok(!text.includes(ACCESS_VALUE) && !text.includes(UPKEY));
});

test("/api/v1/models: needs the access header (not a key), GET only, identical on every call, also without /api prefix", async () => {
  assert.equal((await call("/api/v1/models", { method: "GET", gate: false })).status, 403);
  const post = await call("/api/v1/models", { body: {} });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET");
  assert.equal((await call("/api/v1/models/", { method: "GET" })).status, 200, "trailing slash normalizes");
  const a = await (await call("/api/v1/models", { method: "GET", key: false })).text();
  const b = await (await call("/v1/models", { method: "GET" })).text();
  assert.equal(a, b);
  assert.equal(calls.length, 0);
});

test("/api/v1/models/{id}: known IDs served locally, unknown/odd IDs 404 without echoing input", async () => {
  for (const id of ["claude-fable-5-2", "claude-sonnet-5-5", "claude-opus-5-5"]) {
    const res = await call(`/api/v1/models/${id}`, { method: "GET" });
    assert.equal(res.status, 200, id);
    assert.equal((await res.json()).id, id);
  }
  for (const path of ["/api/v1/models/deepseek-v4.1-flash", "/api/v1/models/claude-opus-4-1", "/api/v1/models/%2e%2e", "/api/v1/models/claude-opus-5-5/extra"]) {
    const res = await call(path, { method: "GET" });
    assert.equal(res.status, 404, path);
    const text = await res.text();
    assert.equal(JSON.parse(text).error.type, "not_found_error");
    assert.ok(!/deepseek|opus-4-1|extra/.test(text), "client input must not be echoed");
  }
  assert.equal((await call("/api/v1/models/claude-opus-5-5", { method: "GET", gate: false })).status, 403);
  assert.equal(calls.length, 0);
});

test("every advertised ID is still rewritten to the fixed model on inference", async () => {
  for (const id of ["claude-fable-5-2", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "anything"]) {
    await call("/api/v1/messages", { body: { ...validBody, model: id } });
  }
  assert.equal(calls.length, 5);
  for (const c of calls) {
    const sent = JSON.parse(c.init.body);
    assert.equal(sent.model, "deepseek-v4.1-flash");
    assert.equal("provider" in sent, false);
  }
});

/* ───────────── leak review: body fields ───────────── */

test("metadata.user_id never leaves; its session UUID becomes the x-opencode-session fallback", async () => {
  const userId = "user_abc_account__session_11111111-2222-3333-4444-555555555555";
  await call("/api/v1/messages", { body: { ...validBody, metadata: { user_id: userId, tag: "keep" } } });
  await call("/api/v1/messages", { body: { ...validBody, metadata: { user_id: userId } } });
  await call("/api/v1/messages", { body: validBody });
  const [a, b, c] = calls.map((x) => JSON.parse(x.init.body));
  assert.deepEqual(a.metadata, { tag: "keep" });
  assert.equal("metadata" in b, false);
  assert.equal("metadata" in c, false);
  assert.ok(!calls.some((x) => x.init.body.includes("11111111-2222")), "the session UUID must not ride along in the body");
  const [ha, hb] = calls.map((x) => new Headers(x.init.headers).get("x-opencode-session"));
  assert.equal(ha, "11111111-2222-3333-4444-555555555555", "derived from metadata.user_id when the client sent no session header");
  assert.equal(hb, "11111111-2222-3333-4444-555555555555");
});

test("non-Anthropic root fields are stripped (transforms/user/session_id/trace/debug)", async () => {
  await call("/api/v1/messages", {
    body: { ...validBody, transforms: ["middle-out"], user: "u1", session_id: "s1", trace: { trace_id: "t" }, debug: { echo_upstream_body: true }, route: "fallback", preset: "p" },
  });
  const sent = JSON.parse(calls[0].init.body);
  for (const k of ["transforms", "user", "session_id", "trace", "debug", "route", "preset"]) assert.equal(k in sent, false, k);
  assert.deepEqual(sent.messages, validBody.messages);
});

test("a prototype-polluting body key cannot alter the forced model/provider", async () => {
  const evil = '{"messages":[],"__proto__":{"model":"evil"},"model":"evil","provider":{"order":["evil"]}}';
  await call("/api/v1/messages", { body: evil });
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model, "deepseek-v4.1-flash");
  assert.equal(sent.provider, undefined);
  assert.equal(({}).model, undefined, "Object.prototype untouched");
});

test("the access value and the upstream key never appear in any response header or body", async () => {
  const responses = [
    await call("/api/v1/messages", { body: validBody }),
    await call("/api/v1/models", { method: "GET" }),
    await call("/nope"),
    await call("/api/v1/messages", { body: "{bad" }),
    await call("/api/v1/messages", { gate: false, body: validBody }),
    await call("/api/v1/messages", { key: false, body: validBody, headers: { authorization: `Bearer ${ACCESS_VALUE}`.slice(0, 7) } }),
  ];
  for (const r of responses) {
    const dump = JSON.stringify([...r.headers]) + (await r.text());
    assert.ok(!dump.includes(ACCESS_VALUE) && !dump.includes(UPKEY));
  }
});
