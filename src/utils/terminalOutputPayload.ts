import { base64ToBytes } from "./base64.ts";
import { createLogger } from "./logger.ts";

const logger = createLogger("frontend.terminal.output-payload");

interface TerminalOutputChannelState {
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

export type TerminalOutputDecision =
  | { kind: "ignore" }
  | { kind: "text"; data: string; endOffset: number }
  | { kind: "raw"; dataBase64?: string; bytes?: Uint8Array; endOffset: number };

const IGNORE_DECISION: TerminalOutputDecision = Object.freeze({ kind: "ignore" });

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
    if (next > byteOffset) return text.slice(codeUnitIndex);
    consumed = next;
    codeUnitIndex += char.length;
  }
  return "";
}

function classifyText(
  rawData: string,
  startOffset: number,
  endOffset: number,
  cursor: number,
  sameSession: boolean,
): TerminalOutputDecision {
  if (sameSession && endOffset <= cursor) return IGNORE_DECISION;
  const trimBytes = sameSession ? Math.max(0, cursor - startOffset) : 0;
  const data = sliceUtf8ByByteOffset(rawData, trimBytes);
  return data ? { kind: "text", data, endOffset } : IGNORE_DECISION;
}

function classifyBytes(
  rawBase64: string,
  startOffset: number,
  endOffset: number,
  cursor: number,
  sameSession: boolean,
  encoding?: string,
): TerminalOutputDecision {
  if (sameSession && endOffset <= cursor) return IGNORE_DECISION;
  const trimBytes = sameSession ? Math.max(0, cursor - startOffset) : 0;
  if (trimBytes <= 0) return { kind: "raw", dataBase64: rawBase64, endOffset };

  const normalizedEncoding = String(encoding || "utf-8").toLowerCase();
  if (normalizedEncoding !== "utf-8" && normalizedEncoding !== "utf8") {
    logger.warn("output-payload.bytes.trim_non_utf8", { encoding: normalizedEncoding, trimBytes });
  }
  const bytes = decodeTerminalOutputBytes(rawBase64);
  const visibleBytes = bytes.subarray(Math.min(trimBytes, bytes.length));
  if (visibleBytes.length === 0) return IGNORE_DECISION;
  return { kind: "raw", bytes: visibleBytes, endOffset };
}

// 关闭事件已由会话注册表按后端 ID 路由，此时输出订阅可能尚未建立或已解绑。
export function remainingTerminalText(
  output: TerminalOutputRawPayload | null | undefined,
  cursorSessionId: string,
  cursor: number,
): string {
  if (!output?.sessionId || typeof output.data !== "string") return "";
  const { startOffset, endOffset } = output;
  if (
    typeof startOffset !== "number" ||
    typeof endOffset !== "number" ||
    !Number.isSafeInteger(startOffset) ||
    !Number.isSafeInteger(endOffset) ||
    startOffset < 0 ||
    endOffset < startOffset
  ) {
    return "";
  }
  const decision = classifyText(
    output.data,
    startOffset,
    endOffset,
    cursor,
    output.sessionId === cursorSessionId,
  );
  return decision.kind === "text" ? decision.data : "";
}

export function classifyTerminalOutputPayload(
  payload: TerminalOutputRawPayload | null | undefined,
  state: TerminalOutputChannelState = {},
): TerminalOutputDecision {
  if (
    !payload ||
    typeof payload.channelId !== "number" ||
    !Number.isSafeInteger(payload.channelId)
  ) {
    return IGNORE_DECISION;
  }
  // 会话身份必须先一致：A→B 直切时旧 channel 的在途 payload 不能记到 B 名下。
  if (!state.sessionId || payload.sessionId !== state.sessionId) return IGNORE_DECISION;
  const channelId = payload.channelId;
  const activeChannel = state.sessionChannelId && channelId === state.sessionChannelId;
  const closingChannel =
    state.closingSessionId === state.sessionId &&
    !!state.closingSessionChannelId &&
    state.closingSessionChannelId === channelId;
  if (!activeChannel && !closingChannel) return IGNORE_DECISION;

  const { startOffset, endOffset } = payload;
  if (
    typeof startOffset !== "number" ||
    typeof endOffset !== "number" ||
    !Number.isSafeInteger(startOffset) ||
    !Number.isSafeInteger(endOffset) ||
    startOffset < 0 ||
    endOffset < startOffset
  ) {
    return IGNORE_DECISION;
  }

  const sameSession = state.terminalOutputCursorSessionId === state.sessionId;
  const cursor = sameSession ? (state.terminalOutputCursor ?? 0) : 0;
  if (payload.kind === "bytes" && typeof payload.dataBase64 === "string" && payload.dataBase64) {
    return classifyBytes(
      payload.dataBase64,
      startOffset,
      endOffset,
      cursor,
      sameSession,
      payload.encoding,
    );
  }
  if (payload.kind === "text" && typeof payload.data === "string" && payload.data) {
    return classifyText(payload.data, startOffset, endOffset, cursor, sameSession);
  }
  return IGNORE_DECISION;
}
