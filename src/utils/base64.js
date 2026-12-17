export function base64ToBytes(base64) {
  const input = String(base64 || "");
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(input);
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
let pairs;

export function bytesToBase64(bytes, omitPadding = false) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64({ omitPadding });
  const length = bytes.length;
  if (length < 256) {
    const encoded = btoa(String.fromCharCode(...bytes));
    return omitPadding ? encoded.replace(/=+$/, "") : encoded;
  }

  // 每 12 位查表得到两个字符，避免把整块数据展开成参数和中间二进制字符串。
  pairs ??= Array.from({ length: 4096 }, (_, i) => alphabet[i >> 6] + alphabet[i & 63]);
  const end = length - (length % 3);
  const chunks = [];
  const block = new Array(Math.min(end / 3, 4096));
  for (let i = 0; i < end; ) {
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
    chunks.push(pairs[bits >> 4], single ? "" : alphabet[(bits & 15) << 2]);
    if (!omitPadding) chunks.push(single ? "==" : "=");
  }
  return chunks.join("");
}
