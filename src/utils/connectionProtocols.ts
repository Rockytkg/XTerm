export const CONNECTION_PROTOCOLS = Object.freeze(["ssh", "telnet", "serial", "vnc", "rdp"]);
export const CONNECTION_PROTOCOL = Object.freeze({
  SSH: "ssh",
  TELNET: "telnet",
  SERIAL: "serial",
  VNC: "vnc",
  RDP: "rdp",
});
const PASSWORD_ONLY_CREDENTIAL_PROTOCOLS = Object.freeze(["telnet", "serial", "vnc", "rdp"]);

function cleanConnectionProtocol(protocol: unknown): string {
  return String(protocol || "")
    .trim()
    .toLowerCase();
}

export function normalizeConnectionProtocol(protocol: unknown): string {
  const normalizedProtocol = cleanConnectionProtocol(protocol);
  return CONNECTION_PROTOCOLS.includes(normalizedProtocol)
    ? normalizedProtocol
    : CONNECTION_PROTOCOL.SSH;
}

export function supportsSavedCredential(protocol: unknown): boolean {
  return CONNECTION_PROTOCOLS.includes(cleanConnectionProtocol(protocol));
}

export function requiresPasswordCredential(protocol: unknown): boolean {
  return PASSWORD_ONLY_CREDENTIAL_PROTOCOLS.includes(normalizeConnectionProtocol(protocol));
}

export function requiresHostKeyVerification(protocol: unknown): boolean {
  return isSshProtocol(protocol);
}

export function isSerialProtocol(protocol: unknown): boolean {
  return normalizeConnectionProtocol(protocol) === CONNECTION_PROTOCOL.SERIAL;
}

export function isTelnetProtocol(protocol: unknown): boolean {
  return normalizeConnectionProtocol(protocol) === CONNECTION_PROTOCOL.TELNET;
}

export function isSshProtocol(protocol: unknown): boolean {
  return normalizeConnectionProtocol(protocol) === CONNECTION_PROTOCOL.SSH;
}

export function isVncProtocol(protocol: unknown): boolean {
  return normalizeConnectionProtocol(protocol) === CONNECTION_PROTOCOL.VNC;
}

export function isRdpProtocol(protocol: unknown): boolean {
  return normalizeConnectionProtocol(protocol) === CONNECTION_PROTOCOL.RDP;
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
