import { asBytes, bytesToBinaryString } from "./bytes.js";
import { TransferError } from "./errors.js";

// 为转义和 Base64 留出空间，同时限制积压和缺少结束符的协议行。
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

function joinBytes(chunks, length) {
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export function isVtSequenceEnd(byte) {
  return (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x41 && byte <= 0x5a);
}

function isProtocolByte(byte) {
  return (
    (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x30 && byte <= 0x39) ||
    byte === 0x23 ||
    byte === 0x3a ||
    byte === 0x2b ||
    byte === 0x2f ||
    byte === 0x3d
  );
}

export class TransferBuffer {
  constructor() {
    this.drain();
    this._pending = null;
    this._scratch = new ArrayBuffer(128);
    this._error = null;
  }

  add(value) {
    if (this._error) return;
    const bytes = asBytes(value);
    if (!bytes.length) return;
    if (
      this._queuedBytes + bytes.length > MAX_BUFFER_BYTES ||
      this._queue.length - this._head >= 65536
    ) {
      this.stop(new TransferError("Transfer buffer limit exceeded"));
      return;
    }
    this._queuedBytes += bytes.length;
    this._queue.push(bytes);
    this._pending?.resolve?.();
    this._pending = null;
  }

  stop(error = new TransferError("Stopped")) {
    this._error ??= error;
    this.drain();
    this._pending?.reject?.(this._error);
    this._pending = null;
  }

  drain() {
    this._queue = [];
    this._head = 0;
    this._queuedBytes = 0;
    this._next = null;
    this._nextOffset = 0;
  }

  async _take() {
    if (this._next && this._nextOffset < this._next.length) {
      return this._next.subarray(this._nextOffset);
    }
    while (this._head === this._queue.length) {
      if (this._error) throw this._error;
      await new Promise((resolve, reject) => {
        this._pending = { resolve, reject };
      });
    }
    this._next = this._queue[this._head];
    this._queue[this._head++] = null;
    this._queuedBytes -= this._next.length;
    if (this._head >= 256 && this._head * 2 >= this._queue.length) {
      this._queue = this._queue.slice(this._head);
      this._head = 0;
    }
    this._nextOffset = 0;
    return this._next;
  }

  async readLine() {
    const chunks = [];
    let length = 0;
    while (true) {
      let next = await this._take();
      const newline = next.indexOf(0x0a);
      if (newline >= 0) {
        this._nextOffset += newline + 1;
        next = next.subarray(0, newline);
      } else {
        this._nextOffset += next.length;
      }
      if (next.includes(0x03)) throw new TransferError("Interrupted");
      length += next.length;
      if (length > MAX_BUFFER_BYTES || chunks.length >= 65536)
        throw new TransferError("Transfer line too long");
      if (!chunks.length && newline >= 0) return bytesToBinaryString(next);
      chunks.push(next);
      if (newline >= 0) return bytesToBinaryString(joinBytes(chunks, length));
    }
  }

  async readWindowsLine() {
    let buffer = new Uint8Array(this._scratch);
    let lastByte = 0x1b;
    let skipEscape = false;
    let hasNewline = false;
    let mayDuplicate = false;
    let hasCursorHome = false;
    let previousHadCursorHome = false;
    let offset = 0;
    while (true) {
      let next = await this._take();
      const marker = next.indexOf(0x21);
      if (marker >= 0) {
        this._nextOffset += marker + 1;
        next = next.subarray(0, marker);
      } else {
        this._nextOffset += next.length;
      }
      for (const byte of next) {
        if (byte === 0x03) throw new TransferError("Interrupted");
        if (byte === 0x0a) hasNewline = true;
        if (skipEscape) {
          if (isVtSequenceEnd(byte)) {
            skipEscape = false;
            if (byte === 0x48 && lastByte >= 0x30 && lastByte <= 0x39) {
              mayDuplicate = true;
            }
          }
          if (lastByte === 0x5b && byte === 0x48) {
            hasCursorHome = true;
          }
          lastByte = byte;
        } else if (byte === 0x1b) {
          skipEscape = true;
          lastByte = byte;
        } else if (isProtocolByte(byte)) {
          if (mayDuplicate) {
            mayDuplicate = false;
            if (
              hasNewline &&
              offset > 0 &&
              (byte === buffer[offset - 1] || previousHadCursorHome)
            ) {
              buffer[offset - 1] = byte;
              continue;
            }
          }
          if (offset >= buffer.length) {
            if (offset >= MAX_BUFFER_BYTES) throw new TransferError("Transfer line too long");
            const grown = new Uint8Array(
              Math.min(MAX_BUFFER_BYTES, buffer.length * 2 + next.length),
            );
            grown.set(buffer.subarray(0, offset));
            buffer = grown;
            this._scratch = grown.buffer;
          }
          buffer[offset++] = byte;
          previousHadCursorHome = hasCursorHome;
          hasCursorHome = false;
          hasNewline = false;
        }
      }
      if (marker >= 0 && offset > 0 && !skipEscape) {
        return bytesToBinaryString(buffer.subarray(0, offset));
      }
    }
  }

  async readBinary(size) {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new TransferError(`Invalid binary size: ${size}`);
    }
    const result = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      let next = await this._take();
      const length = Math.min(size - offset, next.length);
      result.set(next.subarray(0, length), offset);
      offset += length;
      this._nextOffset += length;
    }
    return result;
  }
}
