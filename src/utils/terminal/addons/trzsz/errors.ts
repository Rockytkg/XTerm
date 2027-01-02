import { bytesToUtf8, decodeBuffer, encodeBuffer } from "./bytes.ts";

export class TransferError extends Error {
  type: string | null;
  trace: boolean;

  constructor(message: string, type: string | null = null, trace = false) {
    if (type === "fail" || type === "FAIL" || type === "EXIT") {
      try {
        message = bytesToUtf8(decodeBuffer(message));
      } catch (error) {
        message = `decode [${message}] error: ${error}`;
      }
    } else if (type) {
      message = `[TrzszError] ${type}: ${message}`;
    }
    super(message);
    this.name = "TrzszError";
    this.type = type;
    this.trace = trace;
  }

  isTraceBack(): boolean {
    return this.type !== "fail" && this.type !== "EXIT" && this.trace;
  }

  isRemoteExit(): boolean {
    return this.type === "EXIT";
  }

  isRemoteFail(): boolean {
    return this.type === "fail" || this.type === "FAIL";
  }

  static message(error: unknown): string {
    if (error instanceof TransferError && !error.isTraceBack()) return error.message;
    const stack = (error as { stack?: string } | null | undefined)?.stack;
    return stack ? stack.replace("TrzszError: ", "") : String(error);
  }
}

export function normalizeError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(String(error));
}

export function protocolParseError(line: string): TransferError {
  return new TransferError(encodeBuffer(line), "colon", true);
}
