import { base64ToBytes } from "./base64.ts";
import { createLogger } from "./logger.ts";

const logger = createLogger("frontend.terminal.output-payload");

export interface TerminalOutputChannelState {
  sessionId?: string | null;
  sessionChannelId?: number | null;
  closingSessionId?: string | null;
  closingSessionChannelId?: number | null;
  terminalOutputCursorSessionId?: string | null;
  terminalOutputCursor?: number;
}

export interface TerminalOutputRawPayload {
  kind?: string;
  sessionId?: string | null;
  channelId?: number | null;
  data?: unknown;
  dataBase64?: string;
  encoding?: string;
  startOffset?: number;
  endOffset?: number;
}

interface OutputRange {
  startOffset: number;
  endOffset: number;
}

export interface NormalizedTextOutput {
  data: string;
  dataBase64?: string;
  bytes?: Uint8Array;
  outputKind: "text";
  endOffset: number;
}

export interface NormalizedBytesOutput {
  dataBase64?: string;
  bytes?: Uint8Array;
  data?: string;
  outputKind: "bytes";
  endOffset: number;
}

export type TerminalOutputDecision =
  | { kind: "ignore"; normalized: null }
  | { kind: "raw"; normalized: NormalizedBytesOutput }
  | { kind: "text"; normalized: NormalizedTextOutput };

function isTerminalOutputChannelAccepted(
  payload: TerminalOutputRawPayload | null | undefined,
  state: TerminalOutputChannelState = {},
): boolean {
  const payloadChannelId = payload?.channelId;
  if (!Number.isSafeInteger(payloadChannelId)) return false;
  // 会话身份必须先一致：A→B 直切时旧 channel 的在途 payload 既不属于新会话，
  // 也不能让 A 的 offset 记到 B 名下（否则 B 的回放会被 isStaleRange 整批吞掉）。
  if (!state.sessionId || payload?.sessionId !== state.sessionId) return false;
  if (state.sessionChannelId && payloadChannelId === state.sessionChannelId) return true;
  return (
    !!state.closingSessionId &&
    state.closingSessionId === state.sessionId &&
    state.closingSessionChannelId === payloadChannelId
  );
}

function outputRange(payload: TerminalOutputRawPayload | null | undefined): OutputRange | null {
  const startOffset = payload?.startOffset;
  const endOffset = payload?.endOffset;
  if (
    !Number.isSafeInteger(startOffset) ||
    !Number.isSafeInteger(endOffset) ||
    (startOffset as number) < 0 ||
    (endOffset as number) < (startOffset as number)
  ) {
    return null;
  }
  return { startOffset: startOffset as number, endOffset: endOffset as number };
}

export function decodeTerminalOutputBytes(dataBase64: string = ""): Uint8Array {
  return base64ToBytes(dataBase64, { loose: true });
}

function createTextDecoder(encoding: string): TextDecoder {
  try {
    return new TextDecoder(encoding || "utf-8");
  } catch {
    return new TextDecoder();
  }
}

export function createTerminalOutputByteDecoder() {
  let decoder: TextDecoder | null = null;
  let activeEncoding = "";

  function decodeBytes(bytes: Uint8Array, encoding: string): string {
    const nextEncoding = String(encoding || "utf-8").toLowerCase();
    if (!decoder || activeEncoding !== nextEncoding) {
      decoder = createTextDecoder(nextEncoding);
      activeEncoding = nextEncoding;
    }
    return decoder.decode(bytes, { stream: true });
  }

  return {
    decode(dataBase64: string, encoding = "utf-8") {
      return decodeBytes(decodeTerminalOutputBytes(dataBase64), encoding);
    },
    decodeBytes(bytes: Uint8Array, encoding = "utf-8") {
      return decodeBytes(bytes, encoding);
    },
    reset() {
      decoder = null;
      activeEncoding = "";
    },
  };
}

function sliceUtf8ByByteOffset(text: string, byteOffset: number): string {
  if (byteOffset <= 0 || !text) return text;
  let consumed = 0;
  let codeUnitIndex = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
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

function normalizeTextOutput(
  rawData: string,
  range: OutputRange | null,
  cursor: number,
  sameSession: boolean,
): NormalizedTextOutput | null {
  if (!range || (sameSession && range.endOffset <= cursor)) return null;
  const trimBytes = sameSession ? Math.max(0, cursor - range.startOffset) : 0;
  return {
    data: sliceUtf8ByByteOffset(rawData, trimBytes),
    outputKind: "text",
    endOffset: range.endOffset,
  };
}

// 关闭事件已由会话注册表按后端 ID 路由，此时输出订阅可能尚未建立或已解绑。
export function remainingTerminalText(
  output: (TerminalOutputRawPayload & { sessionId?: string | null }) | null | undefined,
  cursorSessionId: string,
  cursor: number,
): string {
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

function normalizeBytesOutput(
  rawBase64: string,
  range: OutputRange | null,
  cursor: number,
  sameSession: boolean,
  encoding?: string,
): NormalizedBytesOutput | null {
  if (!range || (sameSession && range.endOffset <= cursor)) return null;
  const trimBytes = sameSession ? Math.max(0, cursor - range.startOffset) : 0;
  if (trimBytes <= 0) {
    // 无裁剪时直接透传原始 base64：下游的字节解码器只做唯一一次解码。
    return {
      dataBase64: rawBase64,
      outputKind: "bytes",
      endOffset: range.endOffset,
    };
  }
  const normalizedEncoding = String(encoding || "utf-8").toLowerCase();
  if (normalizedEncoding !== "utf-8" && normalizedEncoding !== "utf8") {
    // 非 UTF-8 编码下 offset 坐标与原始字节坐标可能不一致，留日志便于定位。
    logger.warn("output-payload.bytes.trim_non_utf8", {
      encoding: normalizedEncoding,
      trimBytes,
    });
  }
  const bytes = decodeTerminalOutputBytes(rawBase64);
  const visibleBytes = bytes.subarray(Math.min(trimBytes, bytes.length));
  if (visibleBytes.length === 0) return null;
  return {
    bytes: visibleBytes,
    outputKind: "bytes",
    endOffset: range.endOffset,
  };
}

function normalizeTerminalOutputPayload(
  payload: TerminalOutputRawPayload | null | undefined,
  state: TerminalOutputChannelState = {},
): NormalizedTextOutput | NormalizedBytesOutput | null {
  const payloadKind = payload?.kind;
  const rawData = payloadKind === "text" && typeof payload?.data === "string" ? payload.data : "";
  const rawBase64 =
    payloadKind === "bytes" && typeof payload?.dataBase64 === "string" ? payload.dataBase64 : "";
  if (!rawData && !rawBase64) return null;

  if (!isTerminalOutputChannelAccepted(payload, state)) {
    return null;
  }

  const sameSession = state.terminalOutputCursorSessionId === state.sessionId;
  const cursor = sameSession ? (state.terminalOutputCursor ?? 0) : 0;
  const range = outputRange(payload);
  if (!rawData && rawBase64) {
    return normalizeBytesOutput(rawBase64, range, cursor, sameSession, payload?.encoding);
  }

  return normalizeTextOutput(rawData, range, cursor, sameSession);
}

export function classifyTerminalOutputPayload(
  payload: TerminalOutputRawPayload | null | undefined,
  state: TerminalOutputChannelState = {},
): TerminalOutputDecision {
  const normalized = normalizeTerminalOutputPayload(payload, state);
  if (!normalized) return { kind: "ignore", normalized: null };
  if (normalized.outputKind === "bytes") {
    return { kind: "raw", normalized };
  }
  if (!normalized.data) return { kind: "ignore", normalized: null };
  return { kind: "text", normalized };
}
