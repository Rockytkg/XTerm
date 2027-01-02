export const EMPTY_CONNECTION_CAPABILITIES = Object.freeze({
  shell: false,
  exec: false,
  subsystem: false,
  sftp: false,
  metrics: false,
  resize: false,
  encodingDetection: false,
  serialSignals: false,
  rawOutput: false,
  serialBaudDetection: false,
  video: false,
});

export type ConnectionCapabilities = Record<keyof typeof EMPTY_CONNECTION_CAPABILITIES, boolean> &
  Record<string, boolean>;

export function normalizeConnectionCapabilities(
  capabilities?: Partial<ConnectionCapabilities> | null,
): ConnectionCapabilities {
  return Object.freeze({
    ...EMPTY_CONNECTION_CAPABILITIES,
    ...(capabilities || {}),
  });
}

export function capabilitiesCan(
  capabilities: Record<string, unknown> | null | undefined,
  capability: string,
): boolean {
  return !!capabilities?.[capability];
}

export function connectionCan(
  connection: { capabilities?: Record<string, unknown> | null } | null | undefined,
  capability: string,
): boolean {
  return capabilitiesCan(connection?.capabilities, capability);
}
