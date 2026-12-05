export class AdapterError extends Error {
  constructor(message, status = 400, type = "invalid_request_error") {
    super(message);
    this.name = "AdapterError";
    this.status = status;
    this.type = type;
  }
}

const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,296}$/;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const AUDIO_FORMATS = new Map([
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/flac", "flac"],
  ["audio/mp4", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/ogg", "ogg"],
  ["audio/webm", "webm"],
  ["audio/aac", "aac"],
  ["audio/aiff", "aiff"],
]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function requireModelId(model) {
  if (typeof model !== "string" || !MODEL_ID_RE.test(model)) {
    throw new AdapterError("Set NUMES_MODEL to a canonical Numes model ID from GET /models.");
  }
  return model;
}

function textOnly(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function sourceUrl(source, label) {
  if (typeof source?.url !== "string") {
    throw new AdapterError(label + " must contain a URL or base64 source.");
  }
  let parsed;
  try {
    parsed = new URL(source.url);
  } catch {
    throw new AdapterError(label + " URL is invalid.");
  }
  if (parsed.protocol !== "https:") {
    throw new AdapterError(label + " URL must use HTTPS.");
  }
  return source.url;
}

function imagePart(block) {
  const source = block.source;
  if (!isObject(source)) throw new AdapterError("Image blocks must contain a valid source.");
  let url;
  if (source.type === "base64") {
    const mediaType = String(source.media_type || "").toLowerCase();
    if (!IMAGE_TYPES.has(mediaType) || typeof source.data !== "string") {
      throw new AdapterError("Numes image input supports PNG, JPEG, GIF, and WebP base64 sources.");
    }
    url = "data:" + mediaType + ";base64," + source.data;
  } else if (source.type === "url") {
    url = sourceUrl(source, "Image");
  } else {
    throw new AdapterError("Unsupported image source type.");
  }
  const part = { type: "image_url", image_url: { url: url, detail: "high" } };
  if (isObject(block.cache_control)) part.cache_control = block.cache_control;
  return part;
}

function documentPart(block) {
  const source = block.source;
  if (!isObject(source)) throw new AdapterError("Document blocks must contain a valid source.");
  let fileData;
  if (source.type === "base64") {
    if (String(source.media_type || "").toLowerCase() !== "application/pdf" || typeof source.data !== "string") {
      throw new AdapterError("Numes file input supports PDF base64 sources only.");
    }
    fileData = "data:application/pdf;base64," + source.data;
  } else if (source.type === "url") {
    fileData = sourceUrl(source, "Document");
  } else {
    throw new AdapterError("Unsupported document source type; Numes accepts PDF URL or base64 sources.");
  }
  const file = { file_data: fileData };
  if (typeof block.title === "string" && block.title.length > 0) file.filename = block.title.slice(0, 255);
  const part = { type: "file", file: file };
  if (isObject(block.cache_control)) part.cache_control = block.cache_control;
  return part;
}

function audioPart(block) {
  const source = block.source;
  if (!isObject(source) || source.type !== "base64" || typeof source.data !== "string") {
    throw new AdapterError("Numes audio input requires a base64 audio source.");
  }
  const mediaType = String(source.media_type || "").toLowerCase();
  const format = AUDIO_FORMATS.get(mediaType);
  if (!format) throw new AdapterError("Unsupported audio media type for Numes input.");
  return { type: "input_audio", input_audio: { data: source.data, format: format } };
}

function messageContentParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw new AdapterError("Message content must be a string or an array of content blocks.");
  const parts = [];
  for (const block of content) {
    if (!isObject(block)) throw new AdapterError("Message content contains an invalid block.");
    if (block.type === "text") {
      if (typeof block.text === "string") {
        const part = { type: "text", text: block.text };
        if (isObject(block.cache_control)) part.cache_control = block.cache_control;
        parts.push(part);
      }
    } else if (block.type === "image") {
      parts.push(imagePart(block));
    } else if (block.type === "document") {
      parts.push(documentPart(block));
    } else if (block.type === "audio") {
      parts.push(audioPart(block));
    } else if (block.type === "thinking" || block.type === "redacted_thinking") {
      continue;
    } else if (block.type === "tool_result") {
      throw new AdapterError("Tool results must be converted at the message level.");
    } else {
      throw new AdapterError("Unsupported Anthropic content block type: " + String(block.type));
    }
  }
  if (parts.every((part) => part.type === "text")) return parts.map((part) => part.text).join("");
  return parts;
}

function toolResultMessage(block) {
  const content = textOnly(block.content);
  const prefix = block.is_error === true ? "Tool error: " : "";
  return {
    role: "tool",
    tool_call_id: block.tool_use_id,
    content: prefix + content,
  };
}

function convertUserMessage(message, output) {
  const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  if (!Array.isArray(blocks)) throw new AdapterError("User message content must be a string or an array.");
  let pending = [];
  const flush = () => {
    if (pending.length === 0) return;
    output.push({
      role: "user",
      content: pending.every((part) => part.type === "text")
        ? pending.map((part) => part.text).join("")
        : pending,
    });
    pending = [];
  };
  for (const block of blocks) {
    if (!isObject(block)) throw new AdapterError("User message contains an invalid content block.");
    if (block.type === "tool_result") {
      flush();
      if (typeof block.tool_use_id !== "string" || block.tool_use_id.length === 0) {
        throw new AdapterError("Tool results must include tool_use_id.");
      }
      output.push(toolResultMessage(block));
      continue;
    }
    const converted = messageContentParts([block]);
    if (typeof converted === "string") {
      if (converted.length > 0) pending.push({ type: "text", text: converted });
    } else if (Array.isArray(converted)) {
      pending.push(...converted);
    }
  }
  flush();
}

function convertAssistantMessage(message, output) {
  const blocks = typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : (Array.isArray(message.content) ? message.content : []);
  const text = [];
  const toolCalls = [];
  const reasoning = [];
  const reasoningDetails = [];

  for (const block of blocks) {
    if (!isObject(block)) throw new AdapterError("Assistant message contains an invalid content block.");
    if (block.type === "text") {
      if (typeof block.text === "string") text.push(block.text);
    } else if (block.type === "thinking") {
      const thinking = typeof block.thinking === "string" ? block.thinking : "";
      if (thinking) reasoning.push(thinking);
      if (thinking || typeof block.signature === "string") {
        const detail = { type: "reasoning.text" };
        if (thinking) detail.text = thinking;
        if (typeof block.signature === "string") detail.signature = block.signature;
        reasoningDetails.push(detail);
      }
    } else if (block.type === "redacted_thinking") {
      if (typeof block.data === "string") {
        reasoningDetails.push({ type: "reasoning.encrypted", data: block.data });
      }
    } else if (block.type === "tool_use") {
      if (typeof block.id !== "string" || typeof block.name !== "string") {
        throw new AdapterError("Tool-use blocks must include an id and name.");
      }
      const input = isObject(block.input) ? block.input : {};
      toolCalls.push({
        id: block.id,
        type: "function",
        function: { name: block.name, arguments: JSON.stringify(input) },
      });
    } else {
      throw new AdapterError("Unsupported assistant content block type: " + String(block.type));
    }
  }

  const item = {
    role: "assistant",
    content: text.length ? text.join("") : null,
  };
  if (toolCalls.length) item.tool_calls = toolCalls;
  if (reasoning.length) item.reasoning = reasoning.join("");
  if (reasoningDetails.length) item.reasoning_details = reasoningDetails;
  if (item.content !== null || toolCalls.length || reasoning.length || reasoningDetails.length) output.push(item);
}

function mapToolChoice(choice) {
  if (choice == null) return undefined;
  if (!isObject(choice)) throw new AdapterError("tool_choice must be an object.");
  if (choice.type === "auto") return "auto";
  if (choice.type === "none") return "none";
  if (choice.type === "any") return "required";
  if (choice.type === "tool" && typeof choice.name === "string") {
    return { type: "function", function: { name: choice.name } };
  }
  throw new AdapterError("Unsupported Anthropic tool_choice value.");
}

function parseOutputFormat(outputConfig) {
  const format = outputConfig?.format;
  if (!isObject(format) || format.type !== "json_schema" || !isObject(format.schema)) return undefined;
  return {
    type: "json_schema",
    json_schema: {
      name: typeof format.name === "string" ? format.name : "response",
      strict: true,
      schema: format.schema,
    },
  };
}

export function anthropicToNumesRequest(input, options = {}) {
  if (!isObject(input)) throw new AdapterError("Request body must be a JSON object.");
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    throw new AdapterError("messages must be a non-empty array.");
  }
  const model = requireModelId(options.model);
  const messages = [];

  if (input.system !== undefined && input.system !== null) {
    const system = messageContentParts(input.system);
    if (typeof system === "string" && system.length) messages.push({ role: "system", content: system });
    else if (Array.isArray(system) && system.length) {
      messages.push({ role: "system", content: system.map((part) => part.text || "").join("") });
    }
  }

  for (const message of input.messages) {
    if (!isObject(message) || (message.role !== "user" && message.role !== "assistant")) {
      throw new AdapterError("Each message must have role user or assistant.");
    }
    if (message.role === "user") convertUserMessage(message, messages);
    else convertAssistantMessage(message, messages);
  }

  const request = {
    model: model,
    messages: messages,
    max_tokens: Number.isInteger(input.max_tokens) ? input.max_tokens : 4096,
    stream: input.stream === true,
    reasoning: { effort: "max" },
  };

  if (typeof input.temperature === "number") request.temperature = input.temperature;
  if (typeof input.top_p === "number") request.top_p = input.top_p;
  if (typeof input.top_k === "number") request.top_k = input.top_k;
  if (Array.isArray(input.stop_sequences) && input.stop_sequences.length) request.stop = input.stop_sequences;

  if (Array.isArray(input.tools) && input.tools.length) {
    request.tools = input.tools.map((tool) => {
      if (!isObject(tool) || typeof tool.name !== "string" || !isObject(tool.input_schema)) {
        throw new AdapterError("Each Anthropic tool must include name and input_schema.");
      }
      const fn = {
        name: tool.name,
        parameters: tool.input_schema,
      };
      if (typeof tool.description === "string") fn.description = tool.description;
      return { type: "function", function: fn };
    });
  }

  const toolChoice = mapToolChoice(input.tool_choice);
  if (toolChoice !== undefined) request.tool_choice = toolChoice;
  if (input.tool_choice?.disable_parallel_tool_use === true) request.parallel_tool_calls = false;
  if (input.tool_choice?.disable_parallel_tool_use === false) request.parallel_tool_calls = true;

  const responseFormat = parseOutputFormat(input.output_config);
  if (responseFormat) request.response_format = responseFormat;

  const thinkingBudget = input.thinking?.budget_tokens;
  if (Number.isInteger(thinkingBudget) && thinkingBudget > 0 && thinkingBudget < request.max_tokens) {
    request.reasoning.max_tokens = thinkingBudget;
  }

  if (typeof options.sessionId === "string" && options.sessionId.length > 0) {
    request.session_id = options.sessionId;
  }
  return request;
}

function anthropicMessageId(id) {
  const raw = typeof id === "string" && id.length ? id : "numes";
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
  return safe.startsWith("msg_") ? safe : "msg_" + safe;
}

function parseToolArguments(raw) {
  if (typeof raw !== "string" || raw.length === 0) return {};
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new AdapterError("Numes returned invalid JSON in a tool call.", 502, "api_error");
  }
  if (!isObject(value)) throw new AdapterError("Numes returned non-object tool arguments.", 502, "api_error");
  return value;
}

function usageForAnthropic(usage) {
  const result = {
    input_tokens: Number.isInteger(usage?.prompt_tokens) ? usage.prompt_tokens : 0,
    output_tokens: Number.isInteger(usage?.completion_tokens) ? usage.completion_tokens : 0,
  };
  const cached = usage?.prompt_tokens_details?.cached_tokens;
  if (Number.isInteger(cached) && cached > 0) result.cache_read_input_tokens = cached;
  const cacheWrite = usage?.prompt_tokens_details?.cache_write_tokens;
  if (Number.isInteger(cacheWrite) && cacheWrite > 0) result.cache_creation_input_tokens = cacheWrite;
  return result;
}

function reasoningBlocks(message) {
  const details = Array.isArray(message.reasoning_details) ? message.reasoning_details : [];
  const blocks = [];
  let detailsText = "";
  for (const detail of details) {
    if (!isObject(detail)) continue;
    if (detail.type === "reasoning.text" || detail.type === "reasoning.summary") {
      const thinking = typeof detail.text === "string" ? detail.text : (typeof detail.summary === "string" ? detail.summary : "");
      if (thinking) {
        detailsText += thinking;
        const block = { type: "thinking", thinking: thinking };
        if (typeof detail.signature === "string") block.signature = detail.signature;
        blocks.push(block);
      }
    } else if (detail.type === "reasoning.encrypted" && typeof detail.data === "string") {
      blocks.push({ type: "redacted_thinking", data: detail.data });
    }
  }
  if (blocks.length) {
    const fallback = typeof message.reasoning === "string" ? message.reasoning : "";
    if (fallback && !detailsText) blocks.unshift({ type: "thinking", thinking: fallback });
    return blocks;
  }
  if (typeof message.reasoning === "string" && message.reasoning.length) {
    return [{ type: "thinking", thinking: message.reasoning }];
  }
  return [];
}

export function numesToAnthropicResponse(payload, options = {}) {
  if (!isObject(payload) || !Array.isArray(payload.choices) || !payload.choices[0]) {
    throw new AdapterError("Numes returned an invalid chat completion response.", 502, "api_error");
  }
  const choice = payload.choices[0];
  const message = isObject(choice.message) ? choice.message : {};
  const content = reasoningBlocks(message);
  if (typeof message.content === "string" && message.content.length) {
    content.push({ type: "text", text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part?.type === "text" && typeof part.text === "string") content.push({ type: "text", text: part.text });
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (!isObject(call) || !isObject(call.function)) continue;
      content.push({
        type: "tool_use",
        id: typeof call.id === "string" ? call.id : "toolu_unknown",
        name: typeof call.function.name === "string" ? call.function.name : "unknown",
        input: parseToolArguments(call.function.arguments),
      });
    }
  }
  if (message.refusal && content.length === 0) content.push({ type: "text", text: String(message.refusal) });

  let stopReason = "end_turn";
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) stopReason = "tool_use";
  else if (choice.finish_reason === "length") stopReason = "max_tokens";

  return {
    id: anthropicMessageId(payload.id),
    type: "message",
    role: "assistant",
    model: typeof options.clientModel === "string" ? options.clientModel : payload.model,
    content: content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: usageForAnthropic(payload.usage),
  };
}

function anthropicStopReason(reason, hasToolCalls) {
  if (hasToolCalls || reason === "tool_calls" || reason === "function_call") return "tool_use";
  if (reason === "length") return "max_tokens";
  return "end_turn";
}

function sse(event, payload) {
  return "event: " + event + "\ndata: " + JSON.stringify(payload) + "\n\n";
}

function sseData(raw) {
  const lines = raw.split(/\r?\n/);
  const values = [];
  for (const line of lines) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("data:")) values.push(line.slice(5).replace(/^\s/, ""));
  }
  return values.length ? values.join("\n") : null;
}

function startStreamMessage(state, chunk) {
  if (state.started) return "";
  state.started = true;
  state.messageId = anthropicMessageId(chunk?.id);
  state.model = state.modelAlias;
  const usage = {
    input_tokens: Number.isInteger(chunk?.usage?.prompt_tokens) ? chunk.usage.prompt_tokens : 0,
    output_tokens: 0,
  };
  return sse("message_start", {
    type: "message_start",
    message: {
      id: state.messageId,
      type: "message",
      role: "assistant",
      model: state.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: usage,
    },
  });
}

function startStreamBlock(state, kind, extra = {}) {
  const index = state.nextBlockIndex++;
  state.openBlocks.set(index, kind);
  const block = kind === "text"
    ? { type: "text", text: "" }
    : kind === "thinking"
      ? { type: "thinking", thinking: "" }
      : { type: "tool_use", id: extra.id, name: extra.name, input: {} };
  return { index: index, output: sse("content_block_start", { type: "content_block_start", index: index, content_block: block }) };
}

function streamError(message, type = "api_error") {
  return sse("error", { type: "error", error: { type: type, message: message } });
}

function processStreamPayload(data, state) {
  if (data === "[DONE]") return finalizeStream(state);
  let chunk;
  try {
    chunk = JSON.parse(data);
  } catch {
    state.failed = true;
    return streamError("Numes returned a malformed streaming event.");
  }
  if (isObject(chunk.error)) {
    state.failed = true;
    const message = typeof chunk.error.message === "string" ? chunk.error.message : "Numes streaming request failed.";
    return streamError(message);
  }

  let output = "";
  output += startStreamMessage(state, chunk);
  if (isObject(chunk.usage)) state.usage = chunk.usage;

  const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
  if (!choice) return output;
  const delta = isObject(choice.delta) ? choice.delta : {};

  const details = Array.isArray(delta.reasoning_details) ? delta.reasoning_details : [];
  let hasReasoningText = false;
  for (const detail of details) {
    if (!isObject(detail)) continue;
    if ((detail.type === "reasoning.text" || detail.type === "reasoning.summary") && typeof detail.text === "string" && detail.text.length) {
      hasReasoningText = true;
      if (state.thinkingBlock === null) {
        const started = startStreamBlock(state, "thinking");
        state.thinkingBlock = started.index;
        output += started.output;
      }
      output += sse("content_block_delta", {
        type: "content_block_delta",
        index: state.thinkingBlock,
        delta: { type: "thinking_delta", thinking: detail.text },
      });
    }
    if (detail.type === "reasoning.text" && typeof detail.signature === "string" && detail.signature.length) {
      if (state.thinkingBlock === null) {
        const started = startStreamBlock(state, "thinking");
        state.thinkingBlock = started.index;
        output += started.output;
      }
      output += sse("content_block_delta", {
        type: "content_block_delta",
        index: state.thinkingBlock,
        delta: { type: "signature_delta", signature: detail.signature },
      });
    }
  }
  if (!hasReasoningText && typeof delta.reasoning === "string" && delta.reasoning.length) {
    if (state.thinkingBlock === null) {
      const started = startStreamBlock(state, "thinking");
      state.thinkingBlock = started.index;
      output += started.output;
    }
    output += sse("content_block_delta", {
      type: "content_block_delta",
      index: state.thinkingBlock,
      delta: { type: "thinking_delta", thinking: delta.reasoning },
    });
  }

  if (typeof delta.content === "string" && delta.content.length) {
    if (state.textBlock === null) {
      const started = startStreamBlock(state, "text");
      state.textBlock = started.index;
      output += started.output;
    }
    output += sse("content_block_delta", {
      type: "content_block_delta",
      index: state.textBlock,
      delta: { type: "text_delta", text: delta.content },
    });
  }

  if (Array.isArray(delta.tool_calls)) {
    for (const part of delta.tool_calls) {
      if (!isObject(part)) continue;
      const toolIndex = Number.isInteger(part.index) ? part.index : state.tools.size;
      let tool = state.tools.get(toolIndex);
      if (!tool) {
        tool = {
          anthropicIndex: state.nextBlockIndex++,
          id: typeof part.id === "string" ? part.id : "toolu_" + String(toolIndex),
          name: typeof part.function?.name === "string" ? part.function.name : "",
          pendingArguments: "",
          opened: false,
        };
        state.tools.set(toolIndex, tool);
      }
      if (typeof part.id === "string") tool.id = part.id;
      if (typeof part.function?.name === "string" && part.function.name) tool.name = part.function.name;
      if (typeof part.function?.arguments === "string") tool.pendingArguments += part.function.arguments;
      if (!tool.opened && tool.name) {
        tool.opened = true;
        state.openBlocks.set(tool.anthropicIndex, "tool_use");
        output += sse("content_block_start", {
          type: "content_block_start",
          index: tool.anthropicIndex,
          content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
        });
      }
      if (tool.opened && tool.pendingArguments) {
        output += sse("content_block_delta", {
          type: "content_block_delta",
          index: tool.anthropicIndex,
          delta: { type: "input_json_delta", partial_json: tool.pendingArguments },
        });
        tool.pendingArguments = "";
      }
    }
  }

  if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
    state.finishReason = choice.finish_reason;
  }
  return output;
}

function finalizeStream(state) {
  if (state.finalized || state.failed) return "";
  state.finalized = true;
  let output = "";
  if (!state.started) output += startStreamMessage(state, {});
  const toolCalls = Array.from(state.tools.values()).some((tool) => tool.opened);
  const indexes = Array.from(state.openBlocks.keys()).sort((a, b) => a - b);
  for (const index of indexes) {
    output += sse("content_block_stop", { type: "content_block_stop", index: index });
  }
  state.openBlocks.clear();
  const usage = isObject(state.usage) ? state.usage : {};
  const outputTokens = Number.isInteger(usage.completion_tokens) ? usage.completion_tokens : 0;
  const promptTokens = Number.isInteger(usage.prompt_tokens) ? usage.prompt_tokens : 0;
  const usagePayload = { output_tokens: outputTokens };
  const cached = usage.prompt_tokens_details?.cached_tokens;
  if (Number.isInteger(cached) && cached > 0) usagePayload.cache_read_input_tokens = cached;
  if (promptTokens > 0) usagePayload.input_tokens = promptTokens;
  output += sse("message_delta", {
    type: "message_delta",
    delta: {
      stop_reason: anthropicStopReason(state.finishReason, toolCalls),
      stop_sequence: null,
    },
    usage: usagePayload,
  });
  output += sse("message_stop", { type: "message_stop" });
  return output;
}

export function adaptNumesStream(body, options = {}) {
  if (!body || typeof body.getReader !== "function") {
    throw new AdapterError("Numes did not return a readable stream.", 502, "api_error");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state = {
    modelAlias: options.clientModel || "unknown",
    started: false,
    finalized: false,
    failed: false,
    messageId: null,
    model: null,
    nextBlockIndex: 0,
    openBlocks: new Map(),
    textBlock: null,
    thinkingBlock: null,
    tools: new Map(),
    usage: {},
    finishReason: null,
  };

  async function* generate() {
    let buffer = "";
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        buffer += decoder.decode(result.value, { stream: true });
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const raw = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const data = sseData(raw);
          if (data === null) continue;
          const translated = processStreamPayload(data, state);
          if (translated) yield encoder.encode(translated);
          if (state.finalized || state.failed) return;
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const data = sseData(buffer);
        if (data !== null) {
          const translated = processStreamPayload(data, state);
          if (translated) yield encoder.encode(translated);
        }
      }
      if (!state.finalized && !state.failed) {
        const translated = finalizeStream(state);
        if (translated) yield encoder.encode(translated);
      }
    } finally {
      reader.releaseLock();
    }
  }

  const iterator = generate();
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch {
        controller.enqueue(encoder.encode(streamError("The Numes stream ended unexpectedly.")));
        controller.close();
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
      await iterator.return().catch(() => {});
    },
  });
}
