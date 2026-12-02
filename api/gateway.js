/**
 * Claude Code Desktop -> Vercel Node.js Function -> OpenCode Go -> DeepSeek V4.1 Flash
 *
 * Deploy this file as api/gateway.js. vercel.json rewrites incoming paths to this
 * function while preserving the original path in the private __gateway_path query
 * parameter. The handler also works when called directly with /api/v1/... paths.
 *
 * Security:
 * - ACCESS_HEADER_VALUE is intentionally a source-code constant, not an environment variable.
 * - Replace its placeholder with a newly generated 64-character hexadecimal token.
 * - The x-relay-access header is validated before route selection or body parsing and is
 *   never forwarded upstream.
 * - The OpenCode Go key is supplied by Claude Code as Authorization: Bearer ... or x-api-key.
 *   It is forwarded only as Authorization: Bearer ... to the fixed OpenCode origin.
 *
 * Reasoning:
 * - Every inference request is forced to thinking.type=enabled and output_config.effort=max.
 * - Client-supplied thinking/effort settings cannot lower or disable reasoning.
 * - No fallback to a lower effort is attempted if the upstream rejects the request.
 *
 * Runtime:
 * - Node.js 26.x on Vercel. Vercel's Node 26 runtime uses HTTP/2 by default for built-in
 *   fetch when the upstream supports it; otherwise the networking stack negotiates a
 *   compatible protocol. Do not set VERCEL_FETCH_DISABLE_H2=1 if HTTP/2 is desired.
 * - Response bodies are relayed as streams. Request JSON is buffered only because the
 *   model, thinking, and provider-extension fields must be rewritten.
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

/* ============================ 1. FIXED CONFIGURATION ============================ */

const FIXED = Object.freeze({
  UPSTREAM_ORIGIN: "https://opencode.ai",
  UPSTREAM_MESSAGES_PATH: "/inference/go/anthropic/v1/messages",
  MODEL: "deepseek-v4.1-flash",
  USER_AGENT: "claude-cli/2.1.332 (external, cli)",
});

const ACCESS_HEADER_NAME = "x-relay-access";
// REQUIRED: replace this placeholder with: openssl rand -hex 32
// Do not reuse the token from the uploaded source; rotate it because it was shared.
const ACCESS_HEADER_VALUE = "e31f67f04b03402c3d89beb7d620194caa1dfe6d42a0b53eaea4fed04649f6bf";
const ACCESS_TOKEN_RE = /^[a-f0-9]{64}$/i;

// Optional fixed attribution headers. Empty by design.
const UPSTREAM_APP_HEADERS = Object.freeze({});

// Non-Anthropic / provider-routing fields are removed from the root request body.
const STRIPPED_BODY_FIELDS = Object.freeze([
  "models",
  "route",
  "preset",
  "plugins",
  "transforms",
  "user",
  "session_id",
  "trace",
  "debug",
]);

// Claude Code may put an account/session identifier in metadata.user_id. Extract the
// session UUID first, then drop user_id before forwarding it to the provider.
const DROP_METADATA_USER_ID = true;

const ROUTE_PREFIX = "/api";
const REWRITE_PATH_QUERY_PARAM = "__gateway_path";

// Only this query parameter is permitted upstream, and only with a conservative value.
const FORWARDED_QUERY_PARAMS = new Set(["beta"]);
const QUERY_VALUE_RE = /^[A-Za-z0-9_.,-]{1,64}$/;

/* ============================ 2. MODEL CATALOG ============================ */

const deepFreeze = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

const YES = Object.freeze({ supported: true });
const NO = Object.freeze({ supported: false });

// DeepSeek V4.1 Flash supports enabled/disabled/adaptive thinking and the
// output_config.effort values low/high/max (with documented compatibility aliases).
const CAPABILITIES = deepFreeze({
  batch: NO,
  citations: NO,
  code_execution: NO,
  context_management: {
    clear_thinking_20251015: NO,
    clear_tool_uses_20250919: NO,
    compact_20260112: NO,
    supported: false,
  },
  effort: {
    high: YES,
    low: YES,
    max: YES,
    medium: YES,
    supported: true,
    xhigh: YES,
  },
  image_input: YES,
  pdf_input: NO,
  server_tools: {
    code_execution: NO,
    supported: false,
    web_search: NO,
  },
  structured_outputs: NO,
  thinking: {
    supported: true,
    types: {
      adaptive: YES,
      between_tools: NO,
      disabled: YES,
      enabled: YES,
    },
  },
});

const MODEL_CATALOG = deepFreeze(
  [
    {
      id: "claude-fable-5-2",
      display_name: "Claude Fable 5.2",
      line: "fable",
      created_at: "2026-11-09T00:00:00Z",
    },
    {
      id: "claude-sonnet-5-5",
      display_name: "Claude Sonnet 5.5",
      line: "sonnet",
      created_at: "2026-09-28T00:00:00Z",
    },
    {
      id: "claude-opus-5-5",
      display_name: "Claude Opus 5.5",
      line: "opus",
      created_at: "2026-09-22T00:00:00Z",
    },
  ].map((model) => ({
    type: "model",
    id: model.id,
    display_name: model.display_name,
    created_at: model.created_at,
    lifecycle: "active",
    deprecated_at: null,
    retires_at: null,
    line: model.line,
    max_input_tokens: 1_000_000,
    // Deliberately conservative client-facing cap; the upstream model supports more.
    max_tokens: 128_000,
    capabilities: structuredClone(CAPABILITIES),
  })),
);

const MODEL_LIST_JSON = JSON.stringify({
  data: MODEL_CATALOG,
  has_more: false,
  first_id: MODEL_CATALOG[0].id,
  last_id: MODEL_CATALOG[MODEL_CATALOG.length - 1].id,
});

const MODEL_JSON_BY_ID = new Map(
  MODEL_CATALOG.map((model) => [model.id, JSON.stringify(model)]),
);
const MODELS_PATH = "/v1/models";

/* ============================ 3. LIMITS ============================ */

const LIMITS = Object.freeze({
  DEFAULT_MAX_REQUEST_BYTES: 4 * 1024 * 1024,
  VERCEL_DEFAULT_MAX_REQUEST_BYTES: 4.5 * 1024 * 1024,
  LARGE_BODY_BETA_MAX_REQUEST_BYTES: 20 * 1024 * 1024,
  // The function maxDuration is 300 seconds in vercel.json. This timeout only covers
  // the wait for upstream response headers; the response body then streams without
  // a gateway-side timer, subject to Vercel's total invocation duration.
  UPSTREAM_START_TIMEOUT_MS: 240_000,
});

function getMaxRequestBytes() {
  const requested = Number.parseInt(process.env.MAX_REQUEST_BYTES ?? "", 10);
  const desired = Number.isSafeInteger(requested) && requested > 0
    ? requested
    : LIMITS.DEFAULT_MAX_REQUEST_BYTES;
  const platformLimit = process.env.VERCEL_SUPPORT_LARGE_REQUEST_BODY === "1"
    ? LIMITS.LARGE_BODY_BETA_MAX_REQUEST_BYTES
    : LIMITS.VERCEL_DEFAULT_MAX_REQUEST_BYTES;
  return Math.min(desired, platformLimit, LIMITS.LARGE_BODY_BETA_MAX_REQUEST_BYTES);
}

/* ============================ 4. HEADERS ============================ */

const FORWARD_REQUEST_EXACT = new Set([
  "accept",
  "anthropic-version",
  "anthropic-beta",
]);
const FORWARD_REQUEST_PREFIXES = [];

const DENY_REQUEST_EXACT = new Set([
  "authorization",
  "x-api-key",
  "cookie",
  "forwarded",
  "via",
  "referer",
  "origin",
  "accept-language",
  "x-real-ip",
  "true-client-ip",
  "x-client-ip",
  "x-request-id",
  "x-correlation-id",
  "x-amzn-trace-id",
  "traceparent",
  "tracestate",
  "x-session-id",
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-connection",
]);

const DENY_REQUEST_PREFIXES = [
  "x-forwarded-",
  "x-vercel-",
  "cf-",
  "sec-ch-",
  "sec-fetch-",
  "x-claude-code-",
  "x-stainless-",
  "x-geo-",
];

const FORWARD_RESPONSE_EXACT = new Set([
  "content-type",
  "retry-after",
  "retry-after-ms",
  "x-should-retry",
]);
const FORWARD_RESPONSE_PREFIXES = ["anthropic-ratelimit-"];

const SAFE_HEADERS = Object.freeze({
  "cache-control": "no-store, no-cache, must-revalidate",
  "cdn-cache-control": "no-store",
  "vercel-cdn-cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

/* ============================ 5. ERRORS & LOGGING ============================ */

class GatewayError extends Error {
  constructor(status, type, message, { headers = {}, note } = {}) {
    super(message);
    this.status = status;
    this.type = type;
    this.headers = headers;
    this.note = note;
  }
}

function errorResponse(status, type, message, requestId, extraHeaders = {}) {
  return new Response(
    JSON.stringify({
      type: "error",
      error: { type, message },
      request_id: requestId,
    }),
    {
      status,
      headers: {
        ...SAFE_HEADERS,
        "content-type": "application/json; charset=utf-8",
        "x-gateway-request-id": requestId,
        ...extraHeaders,
      },
    },
  );
}

function log(entry) {
  try {
    console.log(JSON.stringify(entry));
  } catch {
    // Logging must never break a request.
  }
}

/* ============================ 6. AUTHENTICATION ============================ */

const sha256 = (value) => createHash("sha256").update(value, "utf8").digest();
const safeEqual = (left, right) => timingSafeEqual(sha256(left), sha256(right));

function requireAccessHeader(headers, accessToken = ACCESS_HEADER_VALUE) {
  const supplied = headers.get(ACCESS_HEADER_NAME) ?? "";
  const configured = typeof accessToken === "string" && ACCESS_TOKEN_RE.test(accessToken);
  if (!configured || !safeEqual(supplied, accessToken)) {
    throw new GatewayError(403, "permission_error", "Forbidden.", {
      note: "access header missing, invalid, or source-code placeholder not replaced",
    });
  }
}

const UPSTREAM_KEY_RE = /^[\x21-\x7E]{8,512}$/;

function extractUpstreamKey(headers) {
  const bearer = /^Bearer\s+(\S+)$/i.exec((headers.get("authorization") ?? "").trim());
  const key = bearer ? bearer[1] : (headers.get("x-api-key") ?? "").trim();
  if (!UPSTREAM_KEY_RE.test(key)) {
    throw new GatewayError(
      401,
      "authentication_error",
      "Missing API key. Enter your OpenCode Go key (oc_sk_...) as the Gateway API key in Claude Code.",
      { note: "no usable upstream API key from client" },
    );
  }
  return key;
}

/* ============================ 7. ROUTING ============================ */

function normalizePath(pathname) {
  let path = pathname.replace(/\/{2,}/g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  if (path === ROUTE_PREFIX || path.startsWith(`${ROUTE_PREFIX}/`)) {
    path = path.slice(ROUTE_PREFIX.length) || "/";
  }
  return path;
}

function getOriginalPath(url) {
  // A Vercel rewrite sends the original path in this query parameter. Direct calls
  // (including local tests) continue to route using request.url.pathname.
  if (url.pathname === "/api/gateway") {
    const rewrittenPath = url.searchParams.get(REWRITE_PATH_QUERY_PARAM);
    if (rewrittenPath && rewrittenPath.startsWith("/")) return rewrittenPath;
  }
  return url.pathname;
}

/* ============================ 8. ENDPOINT HANDLERS ============================ */

function handleWarmup(ctx) {
  return new Response(null, {
    status: 200,
    headers: {
      ...SAFE_HEADERS,
      "x-gateway-request-id": ctx.requestId,
    },
  });
}

function handleCountTokens() {
  // OpenCode Go does not document a compatible Anthropic token-count endpoint.
  // Claude Code can use its local fallback estimate when this optional route is absent.
  throw new GatewayError(404, "not_found_error", "Token counting is not supported by this gateway.");
}

function jsonResponse(json, requestId) {
  return new Response(json, {
    status: 200,
    headers: {
      ...SAFE_HEADERS,
      "content-type": "application/json; charset=utf-8",
      "x-gateway-request-id": requestId,
    },
  });
}

function handleModels(ctx) {
  return jsonResponse(MODEL_LIST_JSON, ctx.requestId);
}

function handleModel(ctx) {
  const modelId = ctx.path.slice(MODELS_PATH.length + 1);
  const json = MODEL_JSON_BY_ID.get(modelId);
  if (json === undefined) {
    throw new GatewayError(404, "not_found_error", "Model not found.");
  }
  return jsonResponse(json, ctx.requestId);
}

/* ============================ 9. REQUEST VALIDATION & REWRITING ============================ */

function requireJsonContentType(headers) {
  if (!/^application\/json(?:\s*;|$)/i.test(headers.get("content-type") ?? "")) {
    throw new GatewayError(415, "invalid_request_error", "Content-Type must be application/json.");
  }
  const encoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (encoding && encoding !== "identity") {
    throw new GatewayError(415, "invalid_request_error", "Compressed request bodies are not supported.");
  }
}

function tooLarge(limit) {
  return new GatewayError(
    413,
    "request_too_large",
    `Request body exceeds the gateway limit of ${limit} bytes.`,
  );
}

async function readBodyLimited(request, limit) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw tooLarge(limit);
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw tooLarge(limit);
    }
    chunks.push(value);
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
  } catch {
    throw new GatewayError(400, "invalid_request_error", "Request body is not valid UTF-8.");
  }
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function parseJsonObject(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GatewayError(400, "invalid_request_error", "Request body is not valid JSON.");
  }
  if (!isPlainObject(parsed)) {
    throw new GatewayError(400, "invalid_request_error", "Request body must be a JSON object.");
  }
  return parsed;
}

function rewriteBody(body) {
  for (const field of STRIPPED_BODY_FIELDS) delete body[field];
  delete body.provider;

  if (DROP_METADATA_USER_ID && isPlainObject(body.metadata)) {
    delete body.metadata.user_id;
    if (Object.keys(body.metadata).length === 0) delete body.metadata;
  }

  // Force the supported maximum on every inference request, including requests from
  // background classifiers and subagents. Never trust a client-supplied lower setting.
  body.thinking = {
    ...(isPlainObject(body.thinking) ? body.thinking : {}),
    type: "enabled",
  };
  body.output_config = {
    ...(isPlainObject(body.output_config) ? body.output_config : {}),
    effort: "max",
  };

  // Every advertised Claude alias maps to this one fixed OpenCode Go model.
  body.model = FIXED.MODEL;
  return body;
}

function sessionHintFromMetadata(body) {
  if (!isPlainObject(body.metadata) || typeof body.metadata.user_id !== "string") return null;
  const match = /session_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
    body.metadata.user_id,
  );
  return match ? match[1] : null;
}

async function handleMessages(ctx, { fetchImpl }) {
  const { request, url } = ctx;

  const upstreamKey = extractUpstreamKey(request.headers);
  requireJsonContentType(request.headers);
  const rawBody = await readBodyLimited(request, getMaxRequestBytes());
  const body = parseJsonObject(rawBody);

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new GatewayError(400, "invalid_request_error", "`messages` must be a non-empty array.");
  }

  const sessionHint = sessionHintFromMetadata(body);
  const rewrittenBody = rewriteBody(body);

  const upstream = await callUpstream({
    url: buildUpstreamUrl(url),
    headers: buildUpstreamHeaders(request.headers, upstreamKey, sessionHint),
    body: JSON.stringify(rewrittenBody),
    clientSignal: request.signal,
    fetchImpl,
  });

  return relayResponse(upstream, ctx.requestId);
}

/* ============================ 10. UPSTREAM COMMUNICATION ============================ */

function buildUpstreamUrl(incomingUrl) {
  const target = new URL(FIXED.UPSTREAM_MESSAGES_PATH, FIXED.UPSTREAM_ORIGIN);
  for (const [key, value] of incomingUrl.searchParams) {
    if (FORWARDED_QUERY_PARAMS.has(key) && QUERY_VALUE_RE.test(value)) {
      target.searchParams.append(key, value);
    }
  }
  return target;
}

const SESSION_REQUEST_HEADERS = new Set([
  "x-opencode-session",
  "x-claude-code-session-id",
]);
const SESSION_VALUE_RE = /^[A-Za-z0-9_-]{8,128}$/;

function isForwardableRequestHeader(name) {
  // These two session headers are deliberate exceptions to the x-claude-code-* deny rule.
  if (SESSION_REQUEST_HEADERS.has(name)) return true;
  if (
    name === ACCESS_HEADER_NAME ||
    DENY_REQUEST_EXACT.has(name) ||
    DENY_REQUEST_PREFIXES.some((prefix) => name.startsWith(prefix))
  ) {
    return false;
  }
  return FORWARD_REQUEST_EXACT.has(name) || FORWARD_REQUEST_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function resolveSessionHeader(incoming, hint) {
  for (const name of SESSION_REQUEST_HEADERS) {
    const value = (incoming.get(name) ?? "").trim();
    if (SESSION_VALUE_RE.test(value)) return value;
  }
  if (hint !== null && SESSION_VALUE_RE.test(hint)) return hint;
  return `ses_${randomUUID()}`;
}

function buildUpstreamHeaders(incoming, upstreamKey, sessionHint) {
  const outgoing = new Headers();

  for (const [name, value] of incoming) {
    if (isForwardableRequestHeader(name)) outgoing.set(name, value);
  }

  outgoing.set("x-opencode-session", resolveSessionHeader(incoming, sessionHint));
  outgoing.set("authorization", `Bearer ${upstreamKey}`);
  outgoing.set("content-type", "application/json");
  if (!outgoing.has("accept")) outgoing.set("accept", "application/json");
  outgoing.set("user-agent", FIXED.USER_AGENT);

  for (const [name, value] of Object.entries(UPSTREAM_APP_HEADERS)) {
    outgoing.set(name, value);
  }

  return outgoing;
}

async function callUpstream({ url, headers, body, clientSignal, fetchImpl = fetch }) {
  const startTimeout = new AbortController();
  const timer = setTimeout(
    () => startTimeout.abort(),
    LIMITS.UPSTREAM_START_TIMEOUT_MS,
  );
  const signals = [startTimeout.signal];
  if (clientSignal) signals.push(clientSignal);

  try {
    return await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.any(signals),
    });
  } catch (error) {
    if (clientSignal?.aborted) throw error;
    if (startTimeout.signal.aborted) {
      throw new GatewayError(504, "timeout_error", "Upstream did not respond in time.", {
        note: "upstream response-header timeout",
      });
    }
    throw new GatewayError(502, "api_error", "Could not reach the upstream service.", {
      note: `upstream fetch failed: ${error?.name ?? "Error"}${error?.cause?.code ? `/${error.cause.code}` : ""}`,
    });
  } finally {
    // Once response headers arrive, the response body is streamed without this timer.
    clearTimeout(timer);
  }
}

/* ============================ 11. RESPONSE RELAY ============================ */

function normalizeRetryAfter(value) {
  if (/^\d+$/.test(value)) return value;
  const when = Date.parse(value);
  return Number.isNaN(when) ? null : String(Math.max(0, Math.ceil((when - Date.now()) / 1000)));
}

function filterResponseHeaders(upstreamHeaders) {
  const outgoing = new Headers();

  for (const [name, value] of upstreamHeaders) {
    if (!FORWARD_RESPONSE_EXACT.has(name) && !FORWARD_RESPONSE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      continue;
    }
    if (name === "retry-after") {
      const seconds = normalizeRetryAfter(value);
      if (seconds !== null) outgoing.set(name, seconds);
    } else {
      outgoing.set(name, value);
    }
  }

  return outgoing;
}

async function discard(upstream) {
  try {
    await upstream.body?.cancel();
  } catch {
    // Ignore cancellation errors while mapping an upstream error.
  }
}

async function relayResponse(upstream, requestId) {
  if (upstream.status >= 300 && upstream.status < 400) {
    await discard(upstream);
    throw new GatewayError(502, "api_error", "Unexpected upstream redirect.", {
      note: "upstream redirect blocked",
    });
  }

  if (upstream.status === 401) {
    await discard(upstream);
    throw new GatewayError(
      401,
      "authentication_error",
      "OpenCode rejected the API key. Check the Gateway API key in Claude Code.",
      { note: "upstream returned 401" },
    );
  }

  const headers = filterResponseHeaders(upstream.headers);
  const isEventStream = /^text\/event-stream/i.test(headers.get("content-type") ?? "");

  headers.set("cache-control", isEventStream ? "no-store, no-cache, no-transform" : SAFE_HEADERS["cache-control"]);
  headers.set("cdn-cache-control", "no-store");
  headers.set("vercel-cdn-cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-gateway-request-id", requestId);

  // Pass the original upstream ReadableStream directly to the client. No SSE parsing,
  // chunk aggregation, response.text(), or response.json() occurs in the relay.
  const nullBody = upstream.status === 204 || upstream.status === 205;
  return new Response(nullBody ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}

/* ============================ 12. DISPATCH & VERCEL ENTRY POINT ============================ */

const MODEL_ROUTE = { name: "model", methods: ["GET"], handler: handleModel };
const ROUTES = new Map([
  ["/v1/messages", { name: "messages", methods: ["POST"], handler: handleMessages }],
  ["/v1/messages/count_tokens", { name: "count_tokens", methods: ["POST"], handler: handleCountTokens }],
  [MODELS_PATH, { name: "models", methods: ["GET"], handler: handleModels }],
  ["/hello", { name: "warmup", methods: ["HEAD"], handler: handleWarmup }],
]);

async function dispatch(ctx, dependencies) {
  // First operation on every request: authenticate before route selection or body parsing.
  requireAccessHeader(ctx.request.headers, dependencies.accessToken);

  const path = normalizePath(getOriginalPath(ctx.url));
  ctx.path = path;

  const route = ROUTES.get(path) ?? (path.startsWith(`${MODELS_PATH}/`) ? MODEL_ROUTE : undefined);
  ctx.routeName = route?.name ?? "unknown";

  if (!route) {
    throw new GatewayError(404, "not_found_error", "Not found.");
  }
  if (!route.methods.includes(ctx.request.method)) {
    throw new GatewayError(405, "invalid_request_error", "Method not allowed.", {
      headers: { allow: route.methods.join(", ") },
    });
  }

  return route.handler(ctx, dependencies);
}

export function createGateway({
  accessToken = ACCESS_HEADER_VALUE,
  fetchImpl = fetch,
  logFn = log,
} = {}) {
  return async function handleRequest(request) {
    const started = Date.now();
    const ctx = {
      request,
      url: new URL(request.url),
      requestId: randomUUID(),
      routeName: "unknown",
    };

    let response;
    let note;

    try {
      response = await dispatch(ctx, { accessToken, fetchImpl });
    } catch (error) {
      if (error instanceof GatewayError) {
        note = error.note;
        response = errorResponse(error.status, error.type, error.message, ctx.requestId, error.headers);
      } else if (request.signal?.aborted) {
        note = "client aborted";
        response = new Response(null, { status: 499, headers: SAFE_HEADERS });
      } else {
        note = `unhandled ${error?.name ?? "Error"}`;
        response = errorResponse(500, "api_error", "Internal gateway error.", ctx.requestId);
      }
    }

    try {
      logFn({
        id: ctx.requestId,
        route: ctx.routeName,
        method: request.method,
        status: response.status,
        ms: Date.now() - started,
        ...(note ? { note } : {}),
      });
    } catch {
      // Logging must never affect the response.
    }

    return response;
  };
}

export default { fetch: createGateway() };
