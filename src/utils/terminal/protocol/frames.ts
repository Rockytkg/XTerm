export const TERMINAL_FRAME_TYPES = Object.freeze({
  ATTACH: "terminal.attach",
  DETACH: "terminal.detach",
  INPUT_TEXT: "terminal.input.text",
  INPUT_BYTES: "terminal.input.bytes",
  OUTPUT: "terminal.output",
  RAW_OUTPUT: "terminal.raw_output",
  RESIZE: "terminal.resize",
} as const);

export type TerminalFrameType = (typeof TERMINAL_FRAME_TYPES)[keyof typeof TERMINAL_FRAME_TYPES];

export interface TerminalChannelRef {
  sessionId: string;
  channelId?: number | null;
}

export interface TerminalOutputEnvelope<T = any> {
  type: typeof TERMINAL_FRAME_TYPES.OUTPUT;
  payload: T;
}

export function createAttachFrame(
  sessionId: string,
  onOutput: ((frame: TerminalOutputEnvelope) => void) | null = null,
) {
  return { type: TERMINAL_FRAME_TYPES.ATTACH, sessionId, onOutput };
}

export function createDetachFrame(
  sessionId: string,
  channelId: number | null = null,
  subscriptionId: string | null = null,
) {
  return { type: TERMINAL_FRAME_TYPES.DETACH, sessionId, channelId, subscriptionId };
}

export function createInputTextFrame({
  sessionId,
  channelId,
  inputSequence,
  data,
}: TerminalChannelRef & { inputSequence?: number | null; data: string }) {
  return { type: TERMINAL_FRAME_TYPES.INPUT_TEXT, sessionId, channelId, inputSequence, data };
}

export function createInputBytesFrame({
  sessionId,
  channelId,
  inputSequence,
  dataBase64,
}: TerminalChannelRef & { inputSequence?: number | null; dataBase64: string }) {
  return {
    type: TERMINAL_FRAME_TYPES.INPUT_BYTES,
    sessionId,
    channelId,
    inputSequence,
    dataBase64,
  };
}

export function createResizeFrame({
  sessionId,
  channelId,
  cols,
  rows,
  widthPx,
  heightPx,
}: TerminalChannelRef & {
  cols: number;
  rows: number;
  widthPx?: number | null;
  heightPx?: number | null;
}) {
  return {
    type: TERMINAL_FRAME_TYPES.RESIZE,
    sessionId,
    channelId,
    cols,
    rows,
    widthPx,
    heightPx,
  };
}

export function createRawOutputFrame({
  sessionId,
  channelId,
  enabled,
}: TerminalChannelRef & { enabled: boolean }) {
  return { type: TERMINAL_FRAME_TYPES.RAW_OUTPUT, sessionId, channelId, enabled };
}

export function normalizeOutputFrame<T>(payload: T): TerminalOutputEnvelope<T> {
  return { type: TERMINAL_FRAME_TYPES.OUTPUT, payload };
}
