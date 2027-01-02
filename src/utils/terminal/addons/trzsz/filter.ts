import { asBytes, bytesToBinaryString, stringToBytes } from "./bytes.ts";
import { DRAG_INIT_TIMEOUT, TRZSZ_TRIGGER, TRZSZ_TRIGGER_PATTERN } from "./constants.ts";
import { checkDuplicateNames, chooseSendFiles, openSaveFile, parseDragPaths } from "./files.ts";
import type { TrzszFileReader, TrzszMessages } from "./files.ts";
import { chooseDownloadDirectory } from "./ipc.ts";
import { TextProgressBar } from "./progress.ts";
import { stripServerOutput } from "./text.ts";
import { TrzszTransfer } from "./transfer.ts";
import type { TrzszTransferConfig } from "./transfer.ts";

const TRIGGER_BYTES = stringToBytes(TRZSZ_TRIGGER);
const TRZ_COMMANDS = new Set(["trz", "trz -d"]);

function findMagicOffset(output: string | Uint8Array): number {
  if (typeof output === "string") {
    const index = output.lastIndexOf(TRZSZ_TRIGGER);
    return index < 0 ? -1 : index;
  }

  const bytes = asBytes(output);
  if (bytes.length < TRIGGER_BYTES.length) return -1;
  let found = -1;
  for (let index = bytes.indexOf(0x3a); index >= 0; index = bytes.indexOf(0x3a, index + 1)) {
    if (bytes.length - index < TRIGGER_BYTES.length) break;
    let matched = true;
    for (let offset = 0; offset < TRIGGER_BYTES.length; offset += 1) {
      if (bytes[index + offset] !== TRIGGER_BYTES[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      found = index;
      index += TRIGGER_BYTES.length - 1;
    }
  }
  return found;
}

function findMagicKey(output: string | Uint8Array): string | null {
  const index = findMagicOffset(output);
  if (index < 0) return null;
  return typeof output === "string"
    ? output.substring(index)
    : bytesToBinaryString(asBytes(output).subarray(index));
}

function splitAtMagicKey(
  output: string | Uint8Array,
): { prefix: string | Uint8Array; protocol: string | Uint8Array } | null {
  const index = findMagicOffset(output);
  if (index < 0) return null;
  if (typeof output === "string") {
    return {
      prefix: output.substring(0, index),
      protocol: output.substring(index),
    };
  }

  const bytes = asBytes(output);
  return {
    prefix: bytes.subarray(0, index),
    protocol: bytes.subarray(index),
  };
}

export interface LocalTrzszFilterOptions {
  sendToServer: (data: string | Uint8Array) => unknown;
  writeToTerminal: (data: string | Uint8Array) => void;
  onTransferModeChange?: (enabled: boolean) => unknown | Promise<unknown>;
  terminalColumns?: number;
  messages: TrzszMessages;
  maxDataChunkSize?: number;
  dragInitTimeout?: number;
  directoryUpload?: boolean;
}

export class LocalTrzszFilter {
  _sendToServer: (data: string | Uint8Array) => unknown;
  _writeToTerminal: (data: string | Uint8Array) => void;
  _onTransferModeChange?: (enabled: boolean) => unknown | Promise<unknown>;
  _terminalColumns: number;
  _messages: TrzszMessages;
  _maxDataChunkSize?: number;
  _dragInitTimeout: number;
  _directoryUpload: boolean;
  _transfer: TrzszTransfer | null = null;
  _progress: TextProgressBar | null = null;
  _uniqueIds = new Map<string, number>();
  _uploadFiles: TrzszFileReader[] | null = null;
  _uploadResolve: (() => void) | null = null;
  _uploadReject: ((reason?: unknown) => void) | null = null;
  _uploadInterrupting = false;
  _uploadSkipCommand = false;
  _uploadToken = 0;
  _aborted = false;

  constructor({
    sendToServer,
    writeToTerminal,
    onTransferModeChange,
    terminalColumns,
    messages,
    maxDataChunkSize,
    dragInitTimeout,
    directoryUpload,
  }: LocalTrzszFilterOptions) {
    this._sendToServer = sendToServer;
    this._writeToTerminal = writeToTerminal;
    this._onTransferModeChange = onTransferModeChange;
    this._terminalColumns = terminalColumns || 80;
    this._messages = messages;
    this._maxDataChunkSize = maxDataChunkSize;
    this._dragInitTimeout = dragInitTimeout || DRAG_INIT_TIMEOUT;
    this._directoryUpload = directoryUpload !== false;
  }

  setMessages(messages: TrzszMessages) {
    this._messages = messages;
  }

  setTerminalColumns(columns?: number) {
    this._terminalColumns = columns || 80;
    this._progress?.setTerminalColumns?.(columns);
  }

  setOptions({
    maxDataChunkSize,
    dragInitTimeout,
    directoryUpload,
  }: { maxDataChunkSize?: number; dragInitTimeout?: number; directoryUpload?: boolean } = {}) {
    this._maxDataChunkSize = maxDataChunkSize;
    this._dragInitTimeout = dragInitTimeout || DRAG_INIT_TIMEOUT;
    this._directoryUpload = directoryUpload !== false;
  }

  isTransferringFiles() {
    return !!this._transfer;
  }

  isWaitingForUploadStart() {
    return !!this._uploadFiles;
  }

  stopTransferringFiles() {
    this._transfer?.stopTransferring?.();
  }

  abortTransfer() {
    this._aborted = true;
    this._transfer?.stopTransferring?.();
    this._uploadToken += 1;
    this._finishWaitingUpload(new Error("Transfer aborted: view deactivated"));
  }

  processServerOutput(output: string | Uint8Array) {
    if (this.isTransferringFiles()) {
      this._transfer?.addReceivedData(output);
      return;
    }
    if (this._uploadInterrupting) return;
    if (this._uploadSkipCommand) {
      this._uploadSkipCommand = false;
      const stripped = stripServerOutput(output);
      if (typeof stripped === "string" && TRZ_COMMANDS.has(stripped)) {
        this._writeToTerminal("\r\n");
        return;
      }
    }

    const split = splitAtMagicKey(output);
    if (split) {
      this._detectAndHandle(split.protocol);
      const strippedPrefix = stripServerOutput(split.prefix);
      if (typeof strippedPrefix === "string" && TRZ_COMMANDS.has(strippedPrefix)) {
        this._writeToTerminal("\r\n");
        return;
      }
      if (split.prefix.length) this._writeToTerminal(split.prefix);
      return;
    }

    this._writeToTerminal(output);
  }

  processTerminalInput(input: string) {
    if (this.isTransferringFiles()) {
      if (input === "\x03") this.stopTransferringFiles();
      return;
    }
    this._sendToServer(input);
  }

  processBinaryInput(input: string) {
    if (!this.isTransferringFiles()) this._sendToServer(stringToBytes(input));
  }

  async uploadPaths(paths: unknown) {
    const validPaths = Array.isArray(paths)
      ? paths.filter((path): path is string => typeof path === "string")
      : [];
    return this._beginDragUpload(() => parseDragPaths(validPaths));
  }

  async _beginDragUpload(parseFiles: () => Promise<TrzszFileReader[]>): Promise<boolean | void> {
    if (this._uploadFiles || this.isTransferringFiles()) {
      throw new Error("The previous upload has not been completed yet");
    }
    this._uploadFiles = await parseFiles();
    if (!this._uploadFiles?.length) {
      this._uploadFiles = null;
      throw new Error("No files to upload");
    }
    const hasDirectory = this._uploadFiles.some(
      (file) => file.isDir() || file.getRelPath().length > 1,
    );
    if (hasDirectory && !this._directoryUpload) {
      this._uploadFiles = null;
      throw new Error("Directory upload is disabled");
    }
    const uploadToken = ++this._uploadToken;
    try {
      await this._onTransferModeChange?.(true);
    } catch (error) {
      this._uploadToken += 1;
      this._finishWaitingUpload();
      throw error;
    }
    this._uploadInterrupting = true;
    this._sendToServer("\x03");
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (uploadToken !== this._uploadToken || !this._uploadFiles) {
      this._uploadInterrupting = false;
      await this._onTransferModeChange?.(false);
      return false;
    }
    this._uploadInterrupting = false;
    this._uploadSkipCommand = true;
    this._sendToServer(hasDirectory ? "trz -d\r" : "trz\r");
    setTimeout(() => {
      if (uploadToken !== this._uploadToken || !this._uploadFiles) return;
      const reject = this._uploadReject;
      this._finishWaitingUpload();
      const rejectUpload = () => {
        reject?.(new Error("Upload does not start"));
      };
      Promise.resolve()
        .then(() => this._onTransferModeChange?.(false))
        .then(rejectUpload, rejectUpload);
    }, this._dragInitTimeout);
    return new Promise<void>((resolve, reject) => {
      this._uploadResolve = resolve;
      this._uploadReject = reject;
    });
  }

  _finishWaitingUpload(error: Error | null = null) {
    const reject = this._uploadReject;
    this._uploadFiles = null;
    this._uploadResolve = null;
    this._uploadReject = null;
    this._uploadInterrupting = false;
    this._uploadSkipCommand = false;
    if (error) reject?.(error);
  }

  async _detectAndHandle(output: string | Uint8Array) {
    const magic = findMagicKey(output);
    if (!magic) return;
    const match = magic.match(TRZSZ_TRIGGER_PATTERN);
    if (!match) return;
    const uniqueId = match[3] || "";
    if (this._uniqueIdExists(uniqueId)) return;
    const mode = match[1];
    const remoteIsWindows =
      uniqueId === ":1" || (uniqueId.length === 14 && uniqueId.endsWith("10"));
    this._uploadToken += 1;
    this._aborted = false;
    const uploadResolve = this._uploadResolve;
    const uploadReject = this._uploadReject;
    const transfer = new TrzszTransfer({
      sendToServer: this._sendToServer,
      maxDataChunkSize: this._maxDataChunkSize,
    });
    this._transfer = transfer;
    let transferError: unknown = null;
    try {
      // 开启 raw 输出可能失败（如后端拒绝）；必须等它落地再开始传输，
      // 否则协议数据会被当成普通终端输出解析，传输内容损坏。
      await this._onTransferModeChange?.(true);
      if (this._aborted) return;
      if (mode === "S") await this._download(remoteIsWindows);
      if (mode === "R") await this._upload(false, remoteIsWindows);
      if (mode === "D") await this._upload(true, remoteIsWindows);
    } catch (error) {
      if (!this._aborted) {
        transferError = error;
        await transfer.clientError(error);
      }
    } finally {
      await transfer.cleanup();
      this._progress?.showCursor?.();
      this._progress = null;
      this._transfer = null;
      await this._onTransferModeChange?.(false);
      if (!this._aborted) {
        if (transferError) uploadReject?.(transferError);
        else uploadResolve?.();
      }
      this._uploadResolve = null;
      this._uploadReject = null;
    }
  }

  _uniqueIdExists(uniqueId: string): boolean {
    if (uniqueId.length < 8) return false;
    if (uniqueId.length === 14 && uniqueId.endsWith("00")) return false;
    if (this._uniqueIds.has(uniqueId)) return true;
    if (this._uniqueIds.size >= 100) {
      const kept = new Map<string, number>();
      for (const [key, value] of this._uniqueIds) {
        if (value >= 50) kept.set(key, value - 50);
      }
      this._uniqueIds = kept;
    }
    this._uniqueIds.set(uniqueId, this._uniqueIds.size);
    return false;
  }

  _createProgress(config: TrzszTransferConfig) {
    if (config.quiet === true) {
      this._progress = null;
      return;
    }
    this._progress = new TextProgressBar(
      this._writeToTerminal,
      this._terminalColumns,
      config.tmux_pane_width,
    );
    this._progress.hideCursor();
  }

  async _download(remoteIsWindows: boolean) {
    const transfer = this._transfer;
    if (!transfer) return;
    const directory = await chooseDownloadDirectory({
      title: this._messages.chooseDownloadDirectoryTitle,
    });
    if (!directory) {
      transfer.sendAction(false, remoteIsWindows);
      return;
    }
    transfer.sendAction(true, remoteIsWindows);
    const config = await transfer.recvConfig();
    this._createProgress(config);
    const localNames = await transfer.recvFiles(
      { root: directory, maps: new Map(), openSaveFile },
      this._progress,
    );
    await transfer.clientExit(this._messages.formatSavedFiles(localNames, directory.name));
  }

  async _upload(directory: boolean, remoteIsWindows: boolean) {
    const transfer = this._transfer;
    if (!transfer) return;
    if (directory && !this._directoryUpload) {
      transfer.sendAction(false, remoteIsWindows);
      return;
    }
    const files =
      this._uploadFiles || (await chooseSendFiles({ directory, messages: this._messages }));
    this._uploadFiles = null;
    if (!files?.length) {
      transfer.sendAction(false, remoteIsWindows);
      return;
    }
    transfer.sendAction(true, remoteIsWindows);
    const config = await transfer.recvConfig();
    if (config.overwrite === true) checkDuplicateNames(files);
    this._createProgress(config);
    const remoteNames = await transfer.sendFiles(files, this._progress);
    await transfer.clientExit(this._messages.formatSavedFiles(remoteNames, ""));
  }
}
