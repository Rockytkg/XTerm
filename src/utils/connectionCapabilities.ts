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
} as const);

export type ConnectionCapabilities = {
  [K in keyof typeof EMPTY_CONNECTION_CAPABILITIES]: boolean;
};

export type ConnectionCapability = keyof ConnectionCapabilities;

export function normalizeConnectionCapabilities(
  capabilities?: Partial<Record<ConnectionCapability, unknown>> | null,
): ConnectionCapabilities {
  return Object.freeze({
    shell: Boolean(capabilities?.shell),
    exec: Boolean(capabilities?.exec),
    subsystem: Boolean(capabilities?.subsystem),
    sftp: Boolean(capabilities?.sftp),
    metrics: Boolean(capabilities?.metrics),
    resize: Boolean(capabilities?.resize),
    encodingDetection: Boolean(capabilities?.encodingDetection),
    serialSignals: Boolean(capabilities?.serialSignals),
    rawOutput: Boolean(capabilities?.rawOutput),
    serialBaudDetection: Boolean(capabilities?.serialBaudDetection),
    video: Boolean(capabilities?.video),
  });
}

export function capabilitiesCan(
  capabilities: Partial<Record<ConnectionCapability, unknown>> | null | undefined,
  capability: ConnectionCapability,
): boolean {
  return Boolean(capabilities?.[capability]);
}

export function connectionCan(
  connection:
    { capabilities?: Partial<Record<ConnectionCapability, unknown>> | null } | null | undefined,
  capability: ConnectionCapability,
): boolean {
  return capabilitiesCan(connection?.capabilities, capability);
}
