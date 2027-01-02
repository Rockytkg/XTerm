import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeServerMessage,
  encodeClipboardText,
  encodeKey,
  encodePointerButton,
  encodePointerMove,
  encodeResizeRequest,
  encodeWheel,
} from "../src/utils/rdpCodec.ts";

const bytes = (...v: number[]) => new Uint8Array(v).buffer;

function utf8Frame(type: number, size: 2 | 4, text: string) {
  const payload = new TextEncoder().encode(text);
  const buffer = new ArrayBuffer(1 + size + payload.length);
  const view = new DataView(buffer);
  view.setUint8(0, type);
  if (size === 4) view.setUint32(1, payload.length, true);
  else view.setUint16(1, payload.length, true);
  new Uint8Array(buffer, 1 + size).set(payload);
  return buffer;
}

function rect(x: number, y: number, w: number, h: number, pixels: number[]) {
  const data = new Uint8Array(8 + pixels.length);
  const view = new DataView(data.buffer);
  for (const [i, v] of [x, y, w, h].entries()) view.setUint16(i * 2, v, true);
  data.set(pixels, 8);
  return [...data];
}

test("按小端解码 HELLO / RESIZE / CLIPBOARD_TEXT / DISCONNECT / CLIPBOARD_STALLED", () => {
  const cases: Array<[ArrayBuffer, unknown]> = [
    [bytes(1, 0x80, 0x07, 0x38, 0x04), { type: 1, width: 1920, height: 1080 }],
    [bytes(3, 0x00, 0x05, 0x00, 0x03), { type: 3, width: 1280, height: 768 }],
    [utf8Frame(4, 4, "你好 RDP"), { type: 4, text: "你好 RDP" }],
    [utf8Frame(5, 2, "idle timeout"), { type: 5, reason: "idle timeout" }],
    [bytes(6, 0), { type: 6, stalled: false }],
    [bytes(6, 1), { type: 6, stalled: true }],
  ];
  for (const [buf, expected] of cases) assert.deepEqual(decodeServerMessage(buf), expected);
});

test("解码多脏矩形 FRAME，截断或非法消息一律返回 null", () => {
  const raw = [
    2,
    2,
    0,
    ...rect(0, 0, 2, 1, [1, 2, 3, 4, 5, 6, 7, 8]),
    ...rect(5, 6, 1, 1, [9, 10, 11, 12]),
  ];
  const message = decodeServerMessage(new Uint8Array(raw).buffer);
  assert.ok(message && message.type === 2 && message.rects.length === 2);
  const [first, second] = message.rects;
  assert.deepEqual(
    [first.x, first.y, first.width, first.height, ...first.pixels],
    [0, 0, 2, 1, 1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.deepEqual(
    [second.x, second.y, second.width, second.height, ...second.pixels],
    [5, 6, 1, 1, 9, 10, 11, 12],
  );
  for (const bad of [
    bytes(2, 1, 0, 0, 0, 0, 0, 2, 0, 2, 0, 1, 2, 3, 4),
    bytes(2),
    bytes(2, 1),
    bytes(1, 0, 0),
    bytes(6),
    bytes(6, 2),
    bytes(),
    bytes(0x7f, 1, 2),
  ]) {
    assert.equal(decodeServerMessage(bad), null);
  }
});

test("上行键鼠/缩放/剪贴板编码与桥协议字节布局一致", () => {
  const hex = (b: ArrayBuffer) => [...new Uint8Array(b)];
  assert.deepEqual(hex(encodePointerMove(100, 200)), [1, 100, 0, 200, 0]);
  assert.deepEqual(hex(encodePointerButton(1, true)), [2, 1, 1]);
  assert.deepEqual(hex(encodePointerButton(2, false)), [2, 2, 0]);
  assert.deepEqual(hex(encodeWheel(1)), [3, 1, 0]);
  assert.deepEqual(hex(encodeWheel(-3)), [3, 0xfd, 0xff]);
  assert.deepEqual(hex(encodeKey(0x1e, true, 0)), [4, 0x1e, 0, 1, 0]);
  assert.deepEqual(hex(encodeKey(0x53, false, 1)), [4, 0x53, 0, 0, 1]);
  assert.deepEqual(hex(encodeResizeRequest(1440, 900)), [5, 0xa0, 5, 0x84, 3]);
  const clip = new Uint8Array(encodeClipboardText("剪"));
  const utf8 = new TextEncoder().encode("剪");
  assert.equal(clip[0], 6);
  assert.equal(new DataView(clip.buffer).getUint32(1, true), utf8.length);
  assert.deepEqual([...clip.slice(5)], [...utf8]);
});
