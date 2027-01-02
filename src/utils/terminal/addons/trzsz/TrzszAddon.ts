import { bytesToBase64 } from "../../../base64.ts";
import type { IDisposable, ITerminalAddon, Terminal } from "@xterm/xterm";
import { asBytes, bytesIncludeAscii, bytesToBinaryString, payloadBytes } from "./bytes.ts";
import { TRZSZ_TRIGGER } from "./constants.ts";
import { LocalTrzszFilter } from "./filter.ts";
import type { TrzszMessages } from "./files.ts";
import { formatSavedFiles } from "./text.ts";
import { connectionCan } from "../../../connectionCapabilities.ts";

const DEFAULT_TRZSZ_MESSAGES: TrzszMessages = Object.freeze({
  chooseUploadTitle: "Choose files to transfer",
  chooseUploadDirectoryTitle: "Choose folder to transfer",
  chooseDownloadDirectoryTitle: "Choose transfer download folder",
  allFilesLabel: "All files",
  formatSavedFiles,
});

export interface TrzszAddonOptions {
  getSessionContext: () => Record<string, any> | null | undefined;
  restoreFocus?: () => void;
  sendText: (data: string) => unknown;
  sendBytes: (base64: string) => unknown;
  setRawOutput?: (options: { enabled: boolean }) => any;
  writeTerminal: (data: string, options?: { recordable?: boolean }) => unknown;
  enabled?: boolean;
  messages?: Partial<TrzszMessages>;
  maxDataChunkSize?: number;
  dragInitTimeout?: number;
  directoryUpload?: boolean;
}

export class TrzszAddon implements ITerminalAddon {
  _restoreFocus?: () => void;
  _enabled: boolean;
  _getSessionContext: () => Record<string, any> | null | undefined;
  _sendText: (data: string) => unknown;
  _sendBytes: (base64: string) => unknown;
  _setRawOutput?: (options: { enabled: boolean }) => any;
  _writeTerminal: (data: string, options?: { recordable?: boolean }) => unknown;
  _options: {
    maxDataChunkSize?: number;
    dragInitTimeout?: number;
    directoryUpload?: boolean;
  };
  _resizeDisposable: IDisposable | null = null;
  _filter: LocalTrzszFilter | null = null;
  _rawOutputEnabled = false;
  _messageOverrides: Partial<TrzszMessages> | null = null;
  _messages: TrzszMessages = { ...DEFAULT_TRZSZ_MESSAGES };

  constructor({
    getSessionContext,
    restoreFocus,
    sendText,
    sendBytes,
    setRawOutput,
    writeTerminal,
    enabled = true,
    messages = {},
    maxDataChunkSize,
    dragInitTimeout,
    directoryUpload,
  }: TrzszAddonOptions) {
    this._restoreFocus = restoreFocus;
    this._enabled = enabled !== false;
    this._getSessionContext = getSessionContext;
    this._sendText = sendText;
    this._sendBytes = sendBytes;
    this._setRawOutput = setRawOutput;
    this._writeTerminal = writeTerminal;
    this._options = { maxDataChunkSize, dragInitTimeout, directoryUpload };
    this.setMessages(messages);
  }

  activate(terminal: Terminal) {
    this._filter = new LocalTrzszFilter({
      terminalColumns: terminal?.cols || 80,
      messages: this._messages,
      ...this._options,
      writeToTerminal: (output) =>
        this._writeTerminal(
          typeof output === "string" ? output : bytesToBinaryString(asBytes(output)),
          { recordable: true },
        ),
      sendToServer: (input) =>
        typeof input === "string"
          ? this._sendText(input)
          : this._sendBytes(bytesToBase64(asBytes(input), true)),
      onTransferModeChange: (enabled) => {
        const result = this._setRawOutputMode(enabled);
        if (!enabled && this._getSessionContext?.()?.active) this._restoreFocus?.();
        return result;
      },
    });
    this._resizeDisposable = terminal.onResize(({ cols }) => {
      this._filter?.setTerminalColumns(cols);
    });
  }

  dispose() {
    this._resizeDisposable?.dispose?.();
    this._resizeDisposable = null;
    this._filter?.abortTransfer?.();
    this._filter = null;
    this._setRawOutputMode(false);
  }

  isEnabled(): boolean {
    return this._enabled !== false;
  }

  setEnabled(enabled?: boolean) {
    this._enabled = enabled !== false;
  }

  setMessages(messages: Partial<TrzszMessages> = {}) {
    if (messages === this._messageOverrides) return;
    this._messageOverrides = messages;
    this._messages = {
      ...DEFAULT_TRZSZ_MESSAGES,
      ...messages,
    };
    this._filter?.setMessages?.(this._messages);
  }

  setOptions(
    options: {
      maxDataChunkSize?: number;
      dragInitTimeout?: number;
      directoryUpload?: boolean;
    } = {},
  ) {
    this._options = { ...this._options, ...options };
    this._filter?.setOptions?.(this._options);
  }

  processServerOutput(
    payload: { data?: string; dataBase64?: string } | null | undefined,
    decodedBytes: Uint8Array | null = null,
  ): boolean {
    const filter = this._filter;
    if (!filter || !this._canProcess()) return false;
    if (filter.isTransferringFiles() || filter.isWaitingForUploadStart()) {
      const bytes = decodedBytes ?? payloadBytes(payload);
      filter.processServerOutput(bytes);
      return true;
    }

    const text = String(payload?.data || "");
    if (text.includes(TRZSZ_TRIGGER)) {
      this._setRawOutputMode(true);
      filter.processServerOutput(text);
      return true;
    }

    if (decodedBytes !== null || payload?.dataBase64) {
      const bytes = decodedBytes ?? payloadBytes(payload);
      if (bytesIncludeAscii(bytes, TRZSZ_TRIGGER)) {
        this._setRawOutputMode(true);
        filter.processServerOutput(bytes);
        return true;
      }
    }

    return false;
  }

  processTerminalInput(data: string): boolean {
    return this._processWhileTransferring("processTerminalInput", data);
  }

  processBinaryInput(data: string): boolean {
    return this._processWhileTransferring("processBinaryInput", data);
  }

  uploadPaths(paths?: unknown[]): Promise<boolean> {
    if (!this._canProcess() || !paths?.length) return Promise.resolve(false);
    return this._filter?.uploadPaths(paths).then(() => true) ?? Promise.resolve(false);
  }

  _canProcess(): boolean {
    const context = this._getSessionContext?.();
    return (
      !!this._filter && !!context?.active && connectionCan(context, "sftp") && this.isEnabled()
    );
  }

  _setRawOutputMode(enabled: boolean): any {
    if (!connectionCan(this._getSessionContext?.(), "rawOutput")) {
      this._rawOutputEnabled = false;
      return;
    }
    const nextEnabled = enabled === true;
    if (this._rawOutputEnabled === nextEnabled) return;
    this._rawOutputEnabled = nextEnabled;
    return this._setRawOutput?.({ enabled: nextEnabled })?.catch?.(() => {
      this._rawOutputEnabled = !nextEnabled;
      if (nextEnabled) throw new Error("Failed to enable raw terminal output");
    });
  }

  _processWhileTransferring(
    method: "processTerminalInput" | "processBinaryInput",
    data: string,
  ): boolean {
    const filter = this._filter;
    if (!filter || !this._canProcess() || !filter.isTransferringFiles()) return false;
    filter[method](data);
    return true;
  }
}
