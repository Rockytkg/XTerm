import { requiresHostKeyVerification } from "../../utils/connectionProtocols.ts";

export interface JumpHostDraft {
  source: string;
  connectionId: string;
  host: string;
  port: string;
  user: string;
  authMethod: string;
  savedCredentialId: string;
  password: string;
  privateKey: string;
  keyPassphrase: string;
}

export type JumpHostInput = Omit<Partial<JumpHostDraft>, "port"> & {
  port?: string | number;
};

export interface JumpHostConnection {
  id: string;
  protocol?: string | null;
  name?: string;
  host?: string;
  user?: string;
  port?: string | number | null;
}

export type JumpHostIssueKey =
  | "jumpHostSelfReference"
  | "jumpHostSelectionRequired"
  | "jumpHostsRequired"
  | "jumpHostUsernameRequired"
  | "portInvalid"
  | "keyRequired"
  | "jumpHostCredentialRequired";

export type JumpHostIssue = { index: number; key: JumpHostIssueKey } | null;

export function normalizeJumpHost(hop: JumpHostInput = {}): JumpHostDraft {
  const connectionId = hop.connectionId?.trim() || "";
  return {
    source: hop.source || (connectionId ? "connection" : "manual"),
    connectionId,
    host: hop.host?.trim() || "",
    port: hop.port ? String(hop.port).trim() : "",
    user: hop.user?.trim() || "",
    authMethod: hop.authMethod || "password",
    savedCredentialId: hop.savedCredentialId || "",
    password: hop.password ?? "",
    privateKey: hop.privateKey ?? "",
    keyPassphrase: hop.keyPassphrase ?? "",
  };
}

export function validateJumpHosts(
  hops: readonly JumpHostInput[],
  connections: readonly JumpHostConnection[],
  currentId: string,
  credentials: readonly { id: string }[],
): JumpHostIssue {
  for (const [index, hop] of hops.entries()) {
    const id = hop.connectionId?.trim();
    if (hop.source === "connection" || id) {
      if (id && id === currentId) return { index, key: "jumpHostSelfReference" };
      if (!id || !connections.some((c) => c.id === id && requiresHostKeyVerification(c.protocol)))
        return { index, key: "jumpHostSelectionRequired" };
      continue;
    }
    if (!hop.host?.trim()) return { index, key: "jumpHostsRequired" };
    if (!hop.user?.trim()) return { index, key: "jumpHostUsernameRequired" };
    if (hop.port && (!/^\d+$/.test(String(hop.port)) || +hop.port < 1 || +hop.port > 65535))
      return { index, key: "portInvalid" };
    if (hop.authMethod === "key" && !hop.savedCredentialId && !hop.privateKey?.trim())
      return { index, key: "keyRequired" };
    if (hop.savedCredentialId || hop.authMethod === "saved") {
      if (!credentials.some((c) => c.id === hop.savedCredentialId))
        return { index, key: "jumpHostCredentialRequired" };
    }
  }
  return null;
}
