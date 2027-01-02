// tsconfig lib 停留在 ES2023，这里集中收窄 ES2025 原生 Base64 接口（缺失时走 atob/btoa 回退）。
const Base64Uint8ArrayCtor = Uint8Array as Uint8ArrayConstructor & {
  fromBase64?: (input: string) => Uint8Array<ArrayBuffer>;
};

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Uint8Array(256).fill(255);
for (let i = 0; i < BASE64_CHARS.length; i += 1) {
  BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
}

let pairs: string[] | undefined;

function bytesFromBinaryString(binary: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

// 容错路径：atob 拒绝夹杂非法字符的输入时，忽略非字母表字符并在 '=' 处截断。
function base64ToBytesLoose(text: string): Uint8Array<ArrayBuffer> {
  if (!text) return new Uint8Array(0);

  if (typeof Base64Uint8ArrayCtor.fromBase64 === "function") {
    try {
      return Base64Uint8ArrayCtor.fromBase64(text);
    } catch {
      // 兼容旧通道中夹杂无效字符的输出。
    }
  }

  try {
    return bytesFromBinaryString(atob(text));
  } catch {
    // 回退到下方容错手动解码器。
  }

  const maxOutputLength = Math.floor((text.length * 3) / 4);
  const output = new Uint8Array(maxOutputLength);
  let buffer = 0;
  let bits = 0;
  let written = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x3d) break;
    const value = BASE64_LOOKUP[code];
    if (value === 255 || value === undefined) continue;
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

export function base64ToBytes(
  input: string,
  options?: { loose?: boolean },
): Uint8Array<ArrayBuffer> {
  const text = String(input || "");
  if (options?.loose) return base64ToBytesLoose(text);
  if (typeof Base64Uint8ArrayCtor.fromBase64 === "function") {
    return Base64Uint8ArrayCtor.fromBase64(text);
  }
  return bytesFromBinaryString(atob(text));
}

export function bytesToBase64(bytes: Uint8Array, omitPadding = false): string {
  const nativeToBase64 = (
    bytes as Uint8Array & {
      toBase64?: (options?: { omitPadding?: boolean }) => string;
    }
  ).toBase64;
  if (typeof nativeToBase64 === "function") {
    return nativeToBase64.call(bytes, { omitPadding });
  }
  const length = bytes.length;
  if (length < 256) {
    const encoded = btoa(String.fromCharCode(...bytes));
    return omitPadding ? encoded.replace(/=+$/, "") : encoded;
  }

  // 每 12 位查表得到两个字符，避免把整块数据展开成参数和中间二进制字符串。
  pairs ??= Array.from({ length: 4096 }, (_, i) => BASE64_CHARS[i >> 6] + BASE64_CHARS[i & 63]);
  const end = length - (length % 3);
  const chunks: string[] = [];
  const block: string[] = new Array(Math.min(end / 3, 4096));
  for (let i = 0; i < end;) {
    const stop = Math.min(i + 12288, end);
    let count = 0;
    for (; i < stop; i += 3) {
      const bits = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      block[count++] = pairs[bits >> 12] + pairs[bits & 4095];
    }
    block.length = count;
    chunks.push(block.join(""));
  }
  if (end < length) {
    const single = length - end === 1;
    const bits = (bytes[end] << 8) | (single ? 0 : bytes[end + 1]);
    chunks.push(pairs[bits >> 4], single ? "" : BASE64_CHARS[(bits & 15) << 2]);
    if (!omitPadding) chunks.push(single ? "==" : "=");
  }
  return chunks.join("");
}
