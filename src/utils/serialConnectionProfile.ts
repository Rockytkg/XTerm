const SERIAL_LINK_FIELDS = [
  "protocol",
  "host",
  "port",
  "user",
  "serialPort",
  "baudRate",
  "serialQuickAutoBaud",
  "dataBits",
  "flowControl",
  "parity",
  "stopBits",
  "encoding",
  "authMethod",
  "savedCredentialId",
] as const;

export function serialConnectionProfileKey(connection: Record<string, unknown> | null | undefined) {
  return JSON.stringify(SERIAL_LINK_FIELDS.map((field) => connection?.[field] ?? null));
}

export function findReusableSerialSession<T extends { id: string | number }>(
  sessions: readonly T[],
  profileKeyBySession: { get: (id: string | number) => string | undefined },
  connection: Record<string, unknown> | null | undefined,
): T | undefined {
  const currentProfileKey = serialConnectionProfileKey(connection);
  return sessions.find((session) => profileKeyBySession.get(session.id) === currentProfileKey);
}
