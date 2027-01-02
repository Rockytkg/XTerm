export const CONNECTION_PROTOCOLS = Object.freeze([
  "ssh",
  "telnet",
  "serial",
  "vnc",
  "rdp",
] as const);
export type ConnectionProtocol = (typeof CONNECTION_PROTOCOLS)[number];

export const CONNECTION_PROTOCOL = Object.freeze({
  SSH: "ssh",
  TELNET: "telnet",
  SERIAL: "serial",
  VNC: "vnc",
  RDP: "rdp",
} as const satisfies Record<string, ConnectionProtocol>);

const PASSWORD_ONLY_CREDENTIAL_PROTOCOLS: ReadonlySet<ConnectionProtocol> = new Set([
  "telnet",
  "serial",
  "vnc",
  "rdp",
]);

function matchConnectionProtocol(normalized: string): ConnectionProtocol | null {
  switch (normalized) {
    case "ssh":
    case "telnet":
    case "serial":
    case "vnc":
    case "rdp":
      return normalized;
    default:
      return null;
  }
}

export function normalizeConnectionProtocol(protocol: unknown): ConnectionProtocol {
  if (typeof protocol !== "string") return CONNECTION_PROTOCOL.SSH;
  const direct = matchConnectionProtocol(protocol);
  if (direct) return direct;
  return matchConnectionProtocol(protocol.trim().toLowerCase()) ?? CONNECTION_PROTOCOL.SSH;
}

export function supportsSavedCredential(protocol: unknown): boolean {
  if (typeof protocol !== "string") return false;
  const direct = matchConnectionProtocol(protocol);
  if (direct) return true;
  return matchConnectionProtocol(protocol.trim().toLowerCase()) !== null;
}

export function requiresPasswordCredential(protocol: unknown): boolean {
  return PASSWORD_ONLY_CREDENTIAL_PROTOCOLS.has(normalizeConnectionProtocol(protocol));
}

export function isSerialProtocol(protocol: unknown): boolean {
  return protocol === "serial" || normalizeConnectionProtocol(protocol) === "serial";
}

export function isTelnetProtocol(protocol: unknown): boolean {
  return protocol === "telnet" || normalizeConnectionProtocol(protocol) === "telnet";
}

export function isSshProtocol(protocol: unknown): boolean {
  return protocol === "ssh" || normalizeConnectionProtocol(protocol) === "ssh";
}

export function isVncProtocol(protocol: unknown): boolean {
  return protocol === "vnc" || normalizeConnectionProtocol(protocol) === "vnc";
}

export function isRdpProtocol(protocol: unknown): boolean {
  return protocol === "rdp" || normalizeConnectionProtocol(protocol) === "rdp";
}

function protocolDisplayName(protocol: unknown): string {
  return normalizeConnectionProtocol(protocol).toUpperCase();
}

export function connectionEndpointLabel(connectionInput: unknown): string {
  const connection = connectionInput as Record<string, any> | null | undefined;
  const protocol = normalizeConnectionProtocol(connection?.protocol);
  if (protocol === CONNECTION_PROTOCOL.SERIAL) {
    return `${connection?.serialPort || "-"}:${connection?.baudRate || "auto"}`;
  }

  const host = connection?.host || connection?.name || "-";
  const user = connection?.user ? `${connection.user}@` : "";
  const port = connection?.port ? `:${connection.port}` : "";
  return `${user}${host}${port}`;
}

export function terminalTargetLine(connectionInput: unknown): string {
  const connection = connectionInput as Record<string, any> | null | undefined;
  const protocol = protocolDisplayName(connection?.protocol);
  if (isSerialProtocol(connection?.protocol)) {
    const port = connection?.serialPort || connection?.port || connection?.host || "auto";
    const baud = connection?.baudRate || "auto";
    return `${protocol} ${port} @ ${baud}`;
  }

  const host = connection?.host || connection?.name || "";
  const port = connection?.port ? `:${connection.port}` : "";
  return `${protocol} ${host}${port}`.trim();
}
