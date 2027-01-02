import { formatConnectionError } from "../services/ipc/errors.ts";
import type { ConnectionErrorInfo } from "../services/ipc/errors.ts";
import { createSessionPromptQueue } from "./sessionPromptQueue.ts";
import type { CatalogConnection } from "./connectionTypes.ts";

const CREDENTIAL_PROMPT_CODES: Record<string, Set<string>> = {
  ssh: new Set([
    "ssh_user_required",
    "ssh_credential_required",
    "ssh_auth_rejected",
    "ssh_password_auth_failed",
    "ssh_key_auth_failed",
    "ssh_key_decode_failed",
  ]),
  vnc: new Set(["vnc_auth_required", "vnc_auth_failed"]),
  rdp: new Set(["rdp_username_required", "rdp_auth_required", "rdp_auth_failed"]),
};

const MISSING_CREDENTIAL_CODES = new Set([
  "ssh_user_required",
  "ssh_credential_required",
  "vnc_auth_required",
  "rdp_username_required",
  "rdp_auth_required",
]);

const NEW_CREDENTIAL_ONLY_CODES = new Set([
  "ssh_credential_required",
  "vnc_auth_required",
  "rdp_auth_required",
]);

const DEFAULT_PORTS: Record<string, string> = { ssh: "22", vnc: "5900", rdp: "3389" };

export type SshCredentialInput = {
  authMethod?: string;
  username?: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  credentialPersistence?: string;
  typeChangeAction?: string;
};

export type SshCredentialPrompt = {
  attemptToken: number | null;
  connectionId: string;
  sessionId: string;
  reason: "missing" | "rejected";
  saveAllowed: boolean;
  currentCredentialId: string;
  canUpdateCredential: boolean;
  usernameRequired: boolean;
  onAnswer: ((input: SshCredentialInput) => unknown) | null;
  error: ConnectionErrorInfo;
  typeChangeConfirm?: unknown;
  pendingInput?: SshCredentialInput;
  connection: {
    id: string;
    protocol: string;
    name: string;
    host: string;
    port: string | number;
    user: string;
    authMethod: string;
  };
};

export type CredentialPromptContext = {
  attemptToken?: number | null;
  sessionId?: string;
  usernameRequired?: boolean;
  onAnswer?(input: SshCredentialInput): unknown;
};

function isCredentialPromptCode(code: string, protocol?: string): boolean {
  return CREDENTIAL_PROMPT_CODES[String(protocol || "")]?.has(code) ?? false;
}

export function isCredentialPromptError(error: unknown, protocol?: string): boolean {
  return isCredentialPromptCode(formatConnectionError(error).code, protocol);
}

export function createSshCredentialPromptController({
  getConnection,
}: {
  getConnection: (id: string) => CatalogConnection | null | undefined;
}) {
  const queue = createSessionPromptQueue<SshCredentialPrompt>();

  function buildPrompt(
    connectionId: string,
    error: unknown,
    context: CredentialPromptContext = {},
  ): SshCredentialPrompt | null {
    const connection = getConnection?.(connectionId);
    const protocol = connection?.protocol || "";
    if (!connection) return null;
    const formatted = formatConnectionError(error);
    const { code } = formatted;
    if (!isCredentialPromptCode(code, protocol)) return null;
    const saveAllowed = !connection.external && connection.source !== "transient";
    const currentCredentialId = connection.savedCredentialId || "";
    return {
      attemptToken: context.attemptToken ?? null,
      connectionId,
      sessionId: context.sessionId || "",
      reason: MISSING_CREDENTIAL_CODES.has(code) ? "missing" : "rejected",
      saveAllowed,
      currentCredentialId,
      canUpdateCredential:
        saveAllowed && !!currentCredentialId && !NEW_CREDENTIAL_ONLY_CODES.has(code),
      usernameRequired: context.usernameRequired ?? protocol !== "vnc",
      onAnswer: typeof context.onAnswer === "function" ? context.onAnswer : null,
      error: formatted,
      connection: {
        id: connection.id,
        protocol,
        name: connection.name || connection.host || connection.id,
        host: connection.host || "",
        port: connection.port || DEFAULT_PORTS[protocol] || "",
        user: connection.user || "",
        authMethod: connection.authMethod || "password",
      },
    };
  }

  function setPromptForError(
    connectionId: string,
    error: unknown,
    context: CredentialPromptContext = {},
  ): boolean {
    const prompt = buildPrompt(connectionId, error, context);
    return !!prompt && queue.enqueue(prompt);
  }

  return {
    answerPrompt: queue.take,
    cancelPromptForConnection: queue.cancel,
    setPromptForError,
    sshCredentialPrompt: queue.current,
    updatePrompt: queue.enqueue,
  };
}

export type SshCredentialPromptController = ReturnType<typeof createSshCredentialPromptController>;
