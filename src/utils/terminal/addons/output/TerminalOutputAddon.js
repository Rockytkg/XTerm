import { createLogger } from "../../../logger.js";

const logger = createLogger("frontend.terminal.output-addon");

const DEFAULT_WRITE_CHUNK_CHARS = 32 * 1024;
const MIN_WRITE_CHUNK_CHARS = 4096;

function clampWriteEnd(value, start, requestedEnd) {
  let resolved = Math.min(requestedEnd, value.length);
  if (resolved <= start || resolved >= value.length) return resolved;
  const previous = value.charCodeAt(resolved - 1);
  if (previous >= 0xd800 && previous <= 0xdbff) {
    resolved -= 1;
  }
  return Math.max(start + 1, resolved);
}

export class TerminalOutputAddon {
  constructor({ isSerial, onRecordChunk, isDisposed, isRecordingActive, writeChunkChars }) {
    this._isSerial = isSerial;
    this._serialWrites = new Set();
    this._onRecordChunk = onRecordChunk;
    this._hasRecording = typeof onRecordChunk === "function";
    this._isDisposed = isDisposed;
    this._isRecordingActive = isRecordingActive;
    this._terminal = null;
    this._writeLock = Promise.resolve();
    this._generation = 0;
    this._pendingWriteResolve = null;
    this._writeChunkChars = Math.max(
      MIN_WRITE_CHUNK_CHARS,
      Number(writeChunkChars) || DEFAULT_WRITE_CHUNK_CHARS,
    );
  }

  activate(terminal) {
    this._terminal = terminal;
  }

  dispose() {
    this.drop();
    this._terminal = null;
  }

  queue(data, { recordable = false } = {}) {
    if (!data) return;
    if (!this._terminal) return;
    if (this._isDisposed()) return;
    if (recordable && this._isRecordingEnabled()) this._onRecordChunk(data);
    if (this._isSerial?.()) {
      // xterm 按 FIFO 解析。仅显式等待 flush 时需要等解析完成。
      this._writeLock = new Promise((resolve) => {
        const done = () => {
          this._serialWrites.delete(done);
          resolve();
        };
        this._serialWrites.add(done);
        try {
          this._terminal.write(data, done);
        } catch (error) {
          this._serialWrites.delete(done);
          throw error;
        }
      });
      this._writeLock.catch((error) => logger.error("terminal-output.write.failed", error));
      return;
    }

    const generation = this._generation;
    this._writeLock = this._writeLock
      .catch(() => {})
      .then(() => this._writeOutput(data, generation));
    this._writeLock.catch((error) => logger.error("terminal-output.write.failed", error));
  }

  waitForFlush() {
    return this._writeLock;
  }

  resetViewport() {
    this.drop();
    // 旧输出可能仍在 xterm 的解析队列里。CAN 终止残缺序列，RIS 按 FIFO 重置视口。
    this.queue("\x18\x1bc");
  }

  drop() {
    this._generation += 1;
    for (const done of this._serialWrites) done();
    // 终端销毁时 xterm 会静默丢弃队列中的 write 回调；主动收束在途等待，
    // 避免 writeLock 永远挂起。
    this._pendingWriteResolve?.();
    this._pendingWriteResolve = null;
  }

  async _writeOutput(output, generation) {
    if (!this._terminal || !output || this._isDisposed()) return;
    let offset = 0;
    let lastChunkParsed = null;
    // 整个冲刷是同步的（分片之间不 await），视口不可能在中途被移动，无需
    // 捕获/恢复。只等最后一片的解析回调：WriteBuffer 按 FIFO 顺序解析，它
    // 触发即代表本批全部解析完成。
    while (
      generation === this._generation &&
      offset < output.length &&
      this._terminal &&
      !this._isDisposed()
    ) {
      const end = clampWriteEnd(output, offset, offset + this._writeChunkChars);
      const slice = output.slice(offset, end);
      offset = end;
      if (offset < output.length) {
        this._terminal.write(slice);
      } else {
        lastChunkParsed = new Promise((resolve) => {
          this._pendingWriteResolve = resolve;
          this._terminal.write(slice, resolve);
        });
      }
    }
    try {
      if (lastChunkParsed) await lastChunkParsed;
    } finally {
      this._pendingWriteResolve = null;
    }
  }

  _isRecordingEnabled() {
    return this._hasRecording && this._isRecordingActive?.() === true;
  }
}
