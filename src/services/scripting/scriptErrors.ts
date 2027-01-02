export const SCRIPT_ERROR_CODES = Object.freeze({
  STOPPED: "SCRIPT_STOPPED",
  WAIT_TIMEOUT: "SCRIPT_WAIT_TIMEOUT",
  COMMAND: "SCRIPT_COMMAND_ERROR",
  CAPABILITY: "SCRIPT_CAPABILITY_UNAVAILABLE",
} as const);

export type ScriptErrorCode = (typeof SCRIPT_ERROR_CODES)[keyof typeof SCRIPT_ERROR_CODES];

export interface SerializedScriptError {
  name: string;
  message: string;
  code?: string;
  capability?: string;
}

export class ScriptStoppedError extends Error {
  readonly code: typeof SCRIPT_ERROR_CODES.STOPPED;

  constructor() {
    super("script stopped");
    this.name = "ScriptStoppedError";
    this.code = SCRIPT_ERROR_CODES.STOPPED;
  }
}

export class ScriptWaitTimeoutError extends Error {
  readonly code: typeof SCRIPT_ERROR_CODES.WAIT_TIMEOUT;
  pattern: string;
  timeout: number;

  constructor(
    message: string,
    { pattern = "", timeout = 0 }: { pattern?: string; timeout?: number } = {},
  ) {
    super(message);
    this.name = "ScriptWaitTimeoutError";
    this.code = SCRIPT_ERROR_CODES.WAIT_TIMEOUT;
    this.pattern = pattern;
    this.timeout = timeout;
  }
}

export class ScriptCommandError extends Error {
  readonly code: typeof SCRIPT_ERROR_CODES.COMMAND;
  cmd: string;

  constructor(message: string, cmd = "") {
    super(message);
    this.name = "ScriptCommandError";
    this.code = SCRIPT_ERROR_CODES.COMMAND;
    this.cmd = cmd;
  }
}

export class ScriptCapabilityError extends Error {
  readonly code: typeof SCRIPT_ERROR_CODES.CAPABILITY;
  capability: string;

  constructor(capability: string, message = `script capability is unavailable: ${capability}`) {
    super(message);
    this.name = "ScriptCapabilityError";
    this.code = SCRIPT_ERROR_CODES.CAPABILITY;
    this.capability = capability;
  }
}

function errorFields(error: unknown): Record<string, unknown> {
  if ((typeof error !== "object" || error === null) && typeof error !== "function") return {};
  return error as Record<string, unknown>;
}

export function serializeScriptError(error: unknown): SerializedScriptError {
  const fields = errorFields(error);
  return {
    name: typeof fields.name === "string" && fields.name ? fields.name : "Error",
    message: String(fields.message || error || "script failed"),
    ...(fields.code ? { code: String(fields.code) } : {}),
    ...(fields.capability ? { capability: String(fields.capability) } : {}),
  };
}

// Worker 返回的普通对象不是 Error 实例，重建时保留稳定 code/capability 供脚本 catch 分支判断。
export function deserializeScriptError(
  payload: unknown,
): Error & { code?: string; capability?: string } {
  const fields = errorFields(payload);
  const error: Error & { code?: string; capability?: string } = new Error(
    fields.message ? String(fields.message) : "script failed",
  );
  error.name = typeof fields.name === "string" && fields.name ? fields.name : "Error";
  if (fields.code) error.code = String(fields.code);
  if (fields.capability) error.capability = String(fields.capability);
  return error;
}
