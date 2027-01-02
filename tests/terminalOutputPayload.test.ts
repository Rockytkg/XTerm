import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyTerminalOutputPayload,
  createTerminalOutputByteDecoder,
  decodeTerminalOutputBytes,
  remainingTerminalText,
} from "../src/utils/terminalOutputPayload.ts";

function toBase64(bytes: Uint8Array | number[]) {
  return btoa(String.fromCharCode(...bytes));
}

function state(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "session-1",
    sessionChannelId: 7,
    terminalOutputCursor: 0,
    terminalOutputCursorSessionId: "session-1",
    ...overrides,
  };
}

function rawPayload(overrides: Record<string, unknown> = {}) {
  return {
    kind: "bytes",
    sessionId: "session-1",
    channelId: 7,
    dataBase64: toBase64([65, 66, 67, 68]),
    startOffset: 10,
    endOffset: 14,
    ...overrides,
  };
}

function textPayload(overrides: Record<string, unknown> = {}) {
  return {
    kind: "text",
    sessionId: "session-1",
    channelId: 7,
    data: "hello",
    startOffset: 10,
    endOffset: 15,
    ...overrides,
  };
}

const kindOf = (payload: any, channelState = state()) =>
  classifyTerminalOutputPayload(payload, channelState).kind;

test("raw 输出按游标裁剪字节且不重复编码，无裁剪原样透传 base64，全覆盖/缺区间则忽略", () => {
  const partial = classifyTerminalOutputPayload(rawPayload(), state({ terminalOutputCursor: 12 }));
  assert.equal(partial.kind, "raw");
  assert.deepEqual(partial.kind === "raw" ? partial.bytes : null, Uint8Array.from([67, 68]));
  const large = new Uint8Array(40_000).fill(65);
  const big = classifyTerminalOutputPayload(
    rawPayload({
      dataBase64: Buffer.from(large).toString("base64"),
      startOffset: 0,
      endOffset: 40_000,
    }),
    state({ terminalOutputCursor: 1 }),
  );
  assert.equal(big.kind, "raw");
  assert.ok(big.kind === "raw" && big.bytes?.length === 39_999 && big.bytes[0] === 65);
  const fullB64 = toBase64([65, 66, 67, 68]);
  const direct = classifyTerminalOutputPayload(rawPayload(), state());
  assert.ok(direct.kind === "raw" && direct.dataBase64 === fullB64);
  assert.equal(
    kindOf(rawPayload({ endOffset: 12 }), state({ terminalOutputCursor: 12 })),
    "ignore",
  );
  assert.equal(kindOf(rawPayload({ startOffset: undefined, endOffset: undefined })), "ignore");
});

test("文本回放按 UTF-8 字节偏移裁剪且不劈开多字节字符/代理对", () => {
  const payload = textPayload({ data: "A你🙂Z", endOffset: 19 });
  for (const [cursor, expected] of [
    [12, "你🙂Z"],
    [14, "🙂Z"],
    [15, "🙂Z"],
    [18, "Z"],
  ] as const) {
    const decision = classifyTerminalOutputPayload(
      payload,
      state({ terminalOutputCursor: cursor }),
    );
    assert.deepEqual(decision.kind === "text" ? decision.data : decision.kind, expected);
  }
  assert.equal(kindOf(payload, state({ terminalOutputCursor: 19 })), "ignore");
});

test("非输出控制面、跨会话、未匹配 channel 载荷一律忽略；关闭中同会话尾部输出仍接收", () => {
  const base = { sessionId: "session-1", channelId: 7, startOffset: 0, endOffset: 1 };
  const ignored = [
    ...["status", "error", "metrics"].map((kind) => ({ ...base, kind })),
    textPayload({ sessionId: "session-2", data: "leak" }),
    textPayload({ channelId: 99 }),
  ];
  for (const payload of ignored) assert.equal(kindOf(payload), "ignore");
  const closing = classifyTerminalOutputPayload(
    textPayload({ channelId: 11, data: "bye", endOffset: 13 }),
    state({ sessionChannelId: null, closingSessionId: "session-1", closingSessionChannelId: 11 }),
  );
  assert.deepEqual(closing, { kind: "text", data: "bye", endOffset: 13 });
});

test("流式字节解码器跨载荷拼接 UTF-8、复用已解码字节且 reset 丢弃旧会话半字符", () => {
  const decoder = createTerminalOutputByteDecoder();
  const bytes = new TextEncoder().encode("你");
  assert.equal(decoder.decode(toBase64(bytes.subarray(0, 2))), "");
  assert.equal(decoder.decode(toBase64(bytes.subarray(2))), "你");
  assert.deepEqual(decodeTerminalOutputBytes(toBase64(bytes)), bytes);
  assert.equal(decoder.decodeBytes(bytes.subarray(0, 2)), "");
  assert.equal(decoder.decodeBytes(bytes.subarray(2)), "你");
  assert.equal(decoder.decode(toBase64(bytes.subarray(0, 2))), "");
  decoder.reset();
  assert.equal(decoder.decode(toBase64(new TextEncoder().encode("A"))), "A");
});

test("final output 兜底文本按游标只裁剪一次且忽略他人会话尾包", () => {
  const output = { sessionId: "a", data: "中文bye", startOffset: 10, endOffset: 19 };
  assert.deepEqual(
    [
      remainingTerminalText(output, "", 0),
      remainingTerminalText(output, "a", 13),
      remainingTerminalText(output, "a", 19),
      remainingTerminalText(output, "previous", 999),
    ],
    ["中文bye", "文bye", "", "中文bye"],
  );
});
