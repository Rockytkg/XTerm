import { asByteView } from "../../../bytes.ts";
import { base64ToBytes, bytesToBase64 } from "../../../base64.ts";
import { Inflate, deflate } from "pako";

const BASE64_CHUNK_SIZE = 0x8000;
// 协议行（CFG/NAME/MD5/SUCC 等）解码后的合理上限。远端控制的 deflate 数据
// 压缩比可以极高，必须在解压过程中按累计输出设限，不能等展开完再检查。
const MAX_DECODED_LINE_BYTES = 16 * 1024 * 1024;
const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

export function stringToBytes(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index += 1) {
    bytes[index] = value.charCodeAt(index) & 0xff;
  }
  return bytes;
}

export function bytesToBinaryString(bytes: Uint8Array): string {
  let text = "";
  for (let index = 0; index < bytes.length; index += BASE64_CHUNK_SIZE) {
    text += String.fromCharCode(...bytes.subarray(index, index + BASE64_CHUNK_SIZE));
  }
  return text;
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return TEXT_DECODER.decode(bytes);
}

function utf8ToBytes(value: string): Uint8Array {
  return TEXT_ENCODER.encode(value);
}

export function asBytes(value: unknown): Uint8Array {
  const record = value as { type?: string; data?: unknown } | null | undefined;
  if (record?.type === "write") return asBytes(record.data);
  if (typeof value === "string") return stringToBytes(value);
  return asByteView(value);
}

export function payloadBytes(
  payload: { dataBase64?: string; data?: string } | null | undefined,
): Uint8Array {
  const raw = String(payload?.dataBase64 || "");
  if (!raw) return stringToBytes(String(payload?.data || ""));
  return base64ToBytes(raw);
}

const asciiPatternCache = new Map<string, Uint8Array>();

function asciiPattern(ascii: string): Uint8Array {
  let pattern = asciiPatternCache.get(ascii);
  if (!pattern) {
    pattern = stringToBytes(ascii);
    asciiPatternCache.set(ascii, pattern);
  }
  return pattern;
}

export function bytesIncludeAscii(bytes: Uint8Array | null | undefined, ascii: string): boolean {
  if (!bytes?.length || !ascii) return false;
  const pattern = asciiPattern(ascii);
  if (bytes.length < pattern.length) return false;
  // 锚点跳转：只在首个字节命中处校验剩余 pattern，避免朴素双重循环。
  const limit = bytes.length - pattern.length;
  let start = 0;
  while (start <= limit) {
    const anchor = bytes.indexOf(pattern[0], start);
    if (anchor < 0 || anchor > limit) return false;
    let matched = true;
    for (let offset = 1; offset < pattern.length; offset += 1) {
      if (bytes[anchor + offset] !== pattern[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
    start = anchor + 1;
  }
  return false;
}

export function encodeBuffer(value: unknown): string {
  const input = typeof value === "string" ? utf8ToBytes(value) : asBytes(value);
  return bytesToBase64(deflate(input), false);
}

class ProtocolInflate extends Inflate {
  #total = 0;

  onData(chunk: Uint8Array<ArrayBuffer>) {
    this.#total += chunk.length;
    if (this.#total > MAX_DECODED_LINE_BYTES) {
      throw new Error("Decoded protocol payload is too large");
    }
    super.onData(chunk);
  }
}

export function decodeBuffer(value: string): Uint8Array {
  const inflator = new ProtocolInflate();
  if (!inflator.push(base64ToBytes(value), true)) {
    throw new Error(`Invalid protocol payload: ${inflator.msg || "inflate failed"}`);
  }
  return inflator.result;
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
