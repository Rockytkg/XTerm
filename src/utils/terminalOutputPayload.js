import { createLogger } from "./logger.js";

const logger = createLogger("frontend.terminal.output-payload");

function isTerminalOutputChannelAccepted(payload, state = {}) {
  const payloadChannelId = payload?.channelId;
  if (!Number.isSafeInteger(payloadChannelId)) return false;
  // 会话身份必须先一致：A→B 直切时旧 channel 的在途 payload 既不属于新会话，
  // 也不能让 A 的 offset 记到 B 名下（否则 B 的回放会被 isStaleRange 整批吞掉）。
  // closing channel 的尾部输出属于同一会话，sessionId 校验不影响该豁免路径。
  if (!state.sessionId || payload?.sessionId !== state.sessionId) return false;
  if (state.sessionChannelId && payloadChannelId === state.sessionChannelId) return true;
  return (
    !!state.closingSessionId &&
    state.closingSessionId === state.sessionId &&
    state.closingSessionChannelId === payloadChannelId
  );
}

function outputRange(payload) {
  const startOffset = payload?.startOffset;
  const endOffset = payload?.endOffset;
  if (
    !Number.isSafeInteger(startOffset) ||
    !Number.isSafeInteger(endOffset) ||
    startOffset < 0 ||
    endOffset < startOffset
  ) {
    return null;
  }
  return { startOffset, endOffset };
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Uint8Array(256).fill(255);
for (let i = 0; i < BASE64_CHARS.length; i += 1) {
  BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
}

function decodeBase64Bytes(dataBase64) {
  const input = String(dataBase64 || "");
  const inputLength = input.length;
  if (inputLength === 0) return new Uint8Array(0);

  if (typeof Uint8Array.fromBase64 === "function") {
    try {
      return Uint8Array.fromBase64(input);
    } catch {
      // 兼容旧通道中夹杂无效字符的输出。
    }
  }

  // 无 Uint8Array.fromBase64 的 WebKitGTK 走原生 atob 解码标准 base64，避免纯 JS 逐字符位移；
  // atob 遇非空白非法字符抛错时回退下方容错循环。
  try {
    const binary = atob(input);
    const output = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      output[i] = binary.charCodeAt(i);
    }
    return output;
  } catch {
    // fall through to tolerant manual decoder
  }

  const maxOutputLength = Math.floor((inputLength * 3) / 4);
  const output = new Uint8Array(maxOutputLength);
  let buffer = 0;
  let bits = 0;
  let written = 0;

  for (let i = 0; i < inputLength; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0x3d) break; // '=' padding
    const value = BASE64_LOOKUP[code];
    if (value === 255 || value === undefined) continue; // ignore invalid/whitespace characters
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output[written] = (buffer >> bits) & 0xff;
      written += 1;
    }
  }

  return written === maxOutputLength ? output : output.subarray(0, written);
}

export function decodeTerminalOutputBytes(dataBase64) {
  return decodeBase64Bytes(dataBase64);
}

function createTextDecoder(encoding) {
  try {
    return new TextDecoder(encoding || "utf-8");
  } catch {
    return new TextDecoder();
  }
}

export function createTerminalOutputByteDecoder() {
  let decoder = null;
  let activeEncoding = "";

  function decodeBytes(bytes, encoding) {
    const nextEncoding = String(encoding || "utf-8").toLowerCase();
    if (!decoder || activeEncoding !== nextEncoding) {
      decoder = createTextDecoder(nextEncoding);
      activeEncoding = nextEncoding;
    }
    return decoder.decode(bytes, { stream: true });
  }

  return {
    decode(dataBase64, encoding = "utf-8") {
      return decodeBytes(decodeBase64Bytes(dataBase64), encoding);
    },
    decodeBytes(bytes, encoding = "utf-8") {
      return decodeBytes(bytes, encoding);
    },
    reset() {
      decoder = null;
      activeEncoding = "";
    },
  };
}

function sliceUtf8ByByteOffset(text, byteOffset) {
  if (byteOffset <= 0 || !text) return text;
  let consumed = 0;
  let codeUnitIndex = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0);
    let byteLength = 4;
    if (codePoint <= 0x7f) byteLength = 1;
    else if (codePoint <= 0x7ff) byteLength = 2;
    else if (codePoint <= 0xffff) byteLength = 3;
    const next = consumed + byteLength;
    if (next > byteOffset) {
      return text.slice(codeUnitIndex);
    }
    consumed = next;
    codeUnitIndex += char.length;
  }
  return "";
}

function normalizeTextOutput(rawData, range, cursor, sameSession) {
  if (!range || (sameSession && range.endOffset <= cursor)) return null;
  const trimBytes = sameSession ? Math.max(0, cursor - range.startOffset) : 0;
  return {
    data: sliceUtf8ByByteOffset(rawData, trimBytes),
    outputKind: "text",
    endOffset: range.endOffset,
  };
}

// 关闭事件已由会话注册表按后端 ID 路由，此时输出订阅可能尚未建立或已解绑。
export function remainingTerminalText(output, cursorSessionId, cursor) {
  if (!output?.sessionId || typeof output.data !== "string") return "";
  return (
    normalizeTextOutput(
      output.data,
      outputRange(output),
      cursor,
      output.sessionId === cursorSessionId,
    )?.data ?? ""
  );
}

function normalizeBytesOutput(rawBase64, range, cursor, sameSession, encoding) {
  if (!range || (sameSession && range.endOffset <= cursor)) return null;
  const trimBytes = sameSession ? Math.max(0, cursor - range.startOffset) : 0;
  if (trimBytes <= 0) {
    // 无裁剪时直接透传原始 base64：下游的字节解码器会做唯一一次解码，
    // 避免 decode→encode→decode 的三重编解码。非法 base64 由下游解码失败兜底。
    return {
      dataBase64: rawBase64,
      outputKind: "bytes",
      endOffset: range.endOffset,
    };
  }
  const normalizedEncoding = String(encoding || "utf-8").toLowerCase();
  if (normalizedEncoding !== "utf-8" && normalizedEncoding !== "utf8") {
    // 防御性日志：非 UTF-8 编码下 offset 是文本字节坐标，与原始字节坐标不一致，
    // 下面的裁剪可能错位。后端已保证 raw 批次对齐 chunk 边界，走到这里说明
    // 存在未覆盖的路径，留日志便于将来定位（裁剪行为本身不变）。
    logger.warn("output-payload.bytes.trim_non_utf8", {
      encoding: normalizedEncoding,
      trimBytes,
    });
  }
  // 裁剪后直接携带字节：本路径只解码一次，消费方不再做 base64 往返。
  const bytes = decodeBase64Bytes(rawBase64);
  const visibleBytes = bytes.subarray(Math.min(trimBytes, bytes.length));
  if (visibleBytes.length === 0) return null;
  return {
    bytes: visibleBytes,
    outputKind: "bytes",
    endOffset: range.endOffset,
  };
}

function normalizeTerminalOutputPayload(payload, state = {}) {
  const payloadKind = payload?.kind;
  const rawData = payloadKind === "text" && typeof payload.data === "string" ? payload.data : "";
  const rawBase64 =
    payloadKind === "bytes" && typeof payload.dataBase64 === "string" ? payload.dataBase64 : "";
  if (!rawData && !rawBase64) return null;

  if (!isTerminalOutputChannelAccepted(payload, state)) {
    return null;
  }

  const sameSession = state.terminalOutputCursorSessionId === state.sessionId;
  const cursor = sameSession ? state.terminalOutputCursor : 0;
  const range = outputRange(payload);
  if (!rawData && rawBase64) {
    return normalizeBytesOutput(rawBase64, range, cursor, sameSession, payload?.encoding);
  }

  return normalizeTextOutput(rawData, range, cursor, sameSession);
}

export function classifyTerminalOutputPayload(payload, state = {}) {
  const normalized = normalizeTerminalOutputPayload(payload, state);
  if (!normalized?.data && !normalized?.dataBase64 && !normalized?.bytes) {
    return { kind: "ignore", normalized: null };
  }
  if (normalized.outputKind === "bytes") {
    return { kind: "raw", normalized };
  }
  return { kind: "text", normalized };
}
