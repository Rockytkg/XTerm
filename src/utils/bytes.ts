// 归一化 IPC 原始字节响应：自定义协议通道恒为 ArrayBuffer；
// JSON 通道（macOS/iOS 的 WKWebView 或自定义协议失效回退）下退化为数字数组。
export function asByteView(result: unknown): Uint8Array {
  if (result instanceof Uint8Array) return result;
  if (result instanceof ArrayBuffer) return new Uint8Array(result);
  if (ArrayBuffer.isView(result)) {
    return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
  }
  if (Array.isArray(result)) return Uint8Array.from(result as number[]);
  return new Uint8Array(0);
}
