/**
 * Claude Code Desktop -> Vercel Node.js Function -> Numes.
 *
 * The public surface remains Anthropic Messages. Requests are translated to Numes
 * OpenAI Chat Completions; JSON and SSE responses are translated back to Anthropic.
 * Vercel rewrites preserve the incoming path in __gateway_path.
 *
 * The relay access header is checked before route selection and is never forwarded.
 * The Numes inference key is forwarded only as an Authorization Bearer credential.
 * NUMES_MODEL must contain one canonical Numes author/model identifier.
 *
 * Reasoning effort is always requested as max. Reasoning content is not returned to
 * the client or replayed as conversation text.
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { AdapterError, anthropicToNumesRequest, adaptNumesStream, numesToAnthropicResponse } from "./numes-adapter.js";

/* ============================ 1. FIXED CONFIGURATION ============================ */

const FIXED = Object.freeze({
  UPSTREAM_ORIGIN: "https://api.numes.ai",
  UPSTREAM_CHAT_PATH: "/api/v1/chat/completions",
  UPSTREAM_MODELS_PATH: "/api/v1/models",
});

const ACCESS_HEADER_NAME = "x-relay-access";
// REQUIRED: replace this placeholder with: openssl rand -hex 32
// Do not reuse the token from the uploaded source; rotate it because it was shared.
const ACCESS_HEADER_VALUE = "e31f67f04b03402c3d89beb7d620194caa1dfe6d42a0b53eaea4fed04649f6bf";
const ACCESS_TOKEN_RE = /^[a-f0-9]{64}$/i;

// Claude Code can encode its session UUID in metadata.user_id; only the UUID is extracted.

const ROUTE_PREFIX = "/api";
const REWRITE_PATH_QUERY_PARAM = "__gateway_path";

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

const MODELS_PATH = "/v1/models";

function mapNumesModel(model) {
  if (!model || typeof model.id !== "string" || !Number.isInteger(model.created)) return null;
  const supported = new Set(Array.isArray(model.supported_parameters) ? model.supported_parameters : []);
  const modalities = new Set(model.architecture?.input_modalities ?? []);
  const outputLimit = model.maximum_output_length ?? model.top_provider?.max_completion_tokens;
  const contextLimit = model.max_input_tokens
    ?? (Number.isInteger(model.context_length)
      ? Math.max(0, model.context_length - (Number.isInteger(outputLimit) ? outputLimit : 0))
      : 0);
  const efforts = new Set(model.reasoning?.supported_efforts ?? model.supported_efforts ?? []);
  const effort = {};
  for (const name of ["low", "medium", "high", "max", "xhigh"]) effort[name] = efforts.has(name) ? YES : NO;
  effort.supported = supported.has("reasoning") || efforts.size > 0;
  const capabilities = deepFreeze({
    batch: NO, citations: NO, code_execution: NO,
    context_management: { clear_thinking_20251015: NO, clear_tool_uses_20250919: NO, compact_20260112: NO, supported: false },
    effort,
    image_input: modalities.has("image") ? YES : NO,
    pdf_input: modalities.has("file") ? YES : NO,
    server_tools: { code_execution: NO, supported: false, web_search: NO },
    structured_outputs: supported.has("structured_outputs") || supported.has("response_format") ? YES : NO,
    thinking: { supported: effort.supported, types: { adaptive: NO, between_tools: NO, disabled: YES, enabled: effort.supported ? YES : NO } },
  });
  return {
    type: "model",
    id: model.id,
    display_name: typeof model.name === "string" ? model.name : model.id,
    created_at: new Date(model.created * 1000).toISOString(),
    lifecycle: "active",
    deprecated_at: null,
    retires_at: null,
    line: model.id.split("/")[0],
    max_input_tokens: Number.isInteger(contextLimit) ? contextLimit : 0,
    max_tokens: Number.isInteger(outputLimit) ? outputLimit : 0,
    capabilities,
  };
}

function modelListResponse(payload) {
  if (!Array.isArray(payload?.data)) throw new GatewayError(502, "api_error", "Numes returned an invalid model catalogue.");
  const data = payload.data.map(mapNumesModel).filter(Boolean);
  return { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null };
}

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

/* ============================ 4. RESPONSE POLICY ============================ */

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

const UPSTREAM_KEY_RE = /^sk-[\\x21-\\x7E]{5,509}$/;

function extractUpstreamKey(headers) {
  const bearer = /^Bearer\s+(\S+)$/i.exec((headers.get("authorization") ?? "").trim());
  const key = bearer ? bearer[1] : (headers.get("x-api-key") ?? "").trim();
  if (!UPSTREAM_KEY_RE.test(key)) {
    throw new GatewayError(
      401,
      "authentication_error",
      "Missing API key. Enter your Numes inference key (sk-...) as the Gateway API key in Claude Code.",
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
  return new Response(null, { status: 200, headers: { ...SAFE_HEADERS, "x-gateway-request-id": ctx.requestId } });
}
function handleCountTokens() {
  throw new GatewayError(404, "not_found_error", "Token counting is not supported by this gateway.");
}
function jsonResponse(json, requestId, extraHeaders = {}) {
  return new Response(json, {
    status: 200,
    headers: { ...SAFE_HEADERS, "content-type": "application/json; charset=utf-8", "x-gateway-request-id": requestId, ...extraHeaders },
  });
}
function numesResponseHeaders(headers) {
  const result = {};
  for (const name of ["x-request-id", "x-generation-id", "retry-after", "x-affordable-max-tokens"]) {
    const value = headers.get(name);
    if (value !== null) result[name] = value;
  }
  return result;
}
function getUpstreamError(status, payload, headers) {
  const error = isPlainObject(payload?.error) ? payload.error : {};
  const message = status === 401
    ? "Numes rejected the API key. Check that it is an active inference key."
    : (typeof error.message === "string" ? error.message : "Numes request failed.");
  const type = status === 401 ? "authentication_error"
    : status === 403 ? "permission_error"
      : status === 404 ? "not_found_error"
        : status === 413 ? "request_too_large"
          : status === 429 ? "rate_limit_error"
            : status === 408 || status === 504 ? "timeout_error"
              : status === 400 || status === 415 ? "invalid_request_error"
                : "api_error";
  const extraHeaders = {};
  for (const name of ["retry-after", "x-request-id"]) {
    const value = headers?.get(name);
    if (value !== null && value !== undefined) extraHeaders[name] = value;
  }
  return new GatewayError(status, type, message, { headers: extraHeaders, note: "Numes returned HTTP " + status });
}
async function fetchNumesModels(ctx, fetchImpl) {
  const key = extractUpstreamKey(ctx.request.headers);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIMITS.UPSTREAM_START_TIMEOUT_MS);
  try {
    const signals = [controller.signal];
    if (ctx.request.signal) signals.push(ctx.request.signal);
    const response = await fetchImpl(new URL(FIXED.UPSTREAM_MODELS_PATH, FIXED.UPSTREAM_ORIGIN), {
      method: "GET",
      headers: { authorization: "Bearer " + key, accept: "application/json" },
      redirect: "manual", cache: "no-store", signal: AbortSignal.any(signals),
    });
    if (response.status >= 300 && response.status < 400) {
      await discard(response);
      throw new GatewayError(502, "api_error", "Unexpected Numes redirect.");
    }
    if (!response.ok) {
      let payload = {};
      try { payload = await response.json(); } catch { /* use a generic upstream error */ }
      throw getUpstreamError(response.status, payload, response.headers);
    }
    try { return await response.json(); } catch {
      throw new GatewayError(502, "api_error", "Numes returned an invalid model catalogue response.");
    }
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    if (ctx.request.signal?.aborted) throw error;
    if (controller.signal.aborted) throw new GatewayError(504, "timeout_error", "Numes did not return its model catalogue in time.");
    throw new GatewayError(502, "api_error", "Could not reach the Numes service.");
  } finally { clearTimeout(timer); }
}
async function handleModels(ctx, { fetchImpl }) {
  const payload = await fetchNumesModels(ctx, fetchImpl);
  return jsonResponse(JSON.stringify(modelListResponse(payload)), ctx.requestId);
}
async function handleModel(ctx, dependencies) {
  const id = decodeURIComponent(ctx.path.slice(MODELS_PATH.length + 1));
  const payload = await fetchNumesModels(ctx, dependencies.fetchImpl);
  const model = Array.isArray(payload?.data) ? payload.data.find((item) => item?.id === id) : undefined;
  const mapped = mapNumesModel(model);
  if (!mapped) throw new GatewayError(404, "not_found_error", "Model not found.");
  return jsonResponse(JSON.stringify(mapped), ctx.requestId);
}

/* ============================ 9. REQUEST VALIDATION & PROTOCOL CONVERSION ============================ */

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
  const sessionHint = sessionHintFromMetadata(body);
  const bodySession = typeof body.session_id === "string" ? body.session_id.trim() : "";
  const sessionId = bodySession && SESSION_VALUE_RE.test(bodySession)
    ? bodySession
    : resolveSessionHeader(request.headers, sessionHint);

  let numesBody;
  try {
    numesBody = anthropicToNumesRequest(body, { model: process.env.NUMES_MODEL, sessionId });
  } catch (error) {
    if (error instanceof AdapterError) throw new GatewayError(error.status, error.type, error.message);
    throw error;
  }

  const upstream = await callUpstream({
    url: buildUpstreamUrl(url),
    headers: buildUpstreamHeaders(upstreamKey, sessionId),
    body: JSON.stringify(numesBody),
    clientSignal: request.signal,
    fetchImpl,
  });
  if (upstream.status >= 300 && upstream.status < 400) {
    await discard(upstream);
    throw new GatewayError(502, "api_error", "Unexpected Numes redirect.", { note: "Numes redirect blocked" });
  }
  if (!upstream.ok) {
    let payload = {};
    try { payload = await upstream.json(); } catch { /* use a safe generic error */ }
    throw getUpstreamError(upstream.status, payload, upstream.headers);
  }

  const responseHeaders = numesResponseHeaders(upstream.headers);
  const contentType = upstream.headers.get("content-type") ?? "";
  if (body.stream === true || /^text\/event-stream/i.test(contentType)) {
    const stream = adaptNumesStream(upstream.body, {
      clientModel: typeof body.model === "string" ? body.model : "numes",
    });
    return new Response(stream, {
      status: upstream.status,
      headers: {
        ...SAFE_HEADERS,
        "cache-control": "no-store, no-cache, no-transform",
        "content-type": "text/event-stream; charset=utf-8",
        "x-gateway-request-id": ctx.requestId,
        ...responseHeaders,
      },
    });
  }

  let payload;
  try { payload = await upstream.json(); } catch {
    throw new GatewayError(502, "api_error", "Numes returned an invalid chat completion response.");
  }
  let translated;
  try {
    translated = numesToAnthropicResponse(payload, { clientModel: typeof body.model === "string" ? body.model : "numes" });
  } catch (error) {
    if (error instanceof AdapterError) throw new GatewayError(error.status, error.type, error.message);
    throw error;
  }
  return jsonResponse(JSON.stringify(translated), ctx.requestId, responseHeaders);
}

/* ============================ 10. UPSTREAM COMMUNICATION ============================ */

function buildUpstreamUrl() {
  return new URL(FIXED.UPSTREAM_CHAT_PATH, FIXED.UPSTREAM_ORIGIN);
}
const SESSION_REQUEST_HEADERS = new Set(["x-session-id", "x-claude-code-session-id", "x-opencode-session"]);
const SESSION_VALUE_RE = /^[A-Za-z0-9._:-]{1,256}$/;
function resolveSessionHeader(incoming, hint) {
  for (const name of SESSION_REQUEST_HEADERS) {
    const value = (incoming.get(name) ?? "").trim();
    if (SESSION_VALUE_RE.test(value)) return value;
  }
  if (typeof hint === "string" && SESSION_VALUE_RE.test(hint)) return hint;
  return "ses_" + randomUUID();
}
function buildUpstreamHeaders(upstreamKey, sessionId) {
  const outgoing = new Headers({
    authorization: "Bearer " + upstreamKey,
    "content-type": "application/json",
    accept: "application/json",
  });
  if (typeof sessionId === "string" && SESSION_VALUE_RE.test(sessionId)) outgoing.set("x-session-id", sessionId);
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

/* ============================ 11. UPSTREAM BODY CLEANUP ============================ */

async function discard(upstream) {
  try {
    await upstream.body?.cancel();
  } catch {
    // Ignore cancellation errors while mapping an upstream error.
  }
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
      } else if (error instanceof AdapterError) {
        response = errorResponse(error.status, error.type, error.message, ctx.requestId);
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
