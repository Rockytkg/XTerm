import { requiresPasswordCredential } from "./connectionProtocols.ts";

export const CREDENTIAL_TYPE_CHANGE_ACTION = Object.freeze({
  UPDATE_EXISTING: "updateExisting",
  CREATE_NEW: "createNew",
  CANCEL: "cancel",
});

function credentialTypeChanged(
  credential: { id?: unknown; credType?: unknown } | null | undefined,
  nextType: unknown,
) {
  return !!credential?.id && !!nextType && credential.credType !== nextType;
}

function passwordOnlyCredentialUsages(
  usages: Array<Record<string, any>> = [],
  connections: Array<Record<string, any>> = [],
) {
  const connectionById = new Map<unknown, Record<string, any>>(
    (Array.isArray(connections) ? connections : [])
      .filter((connection) => connection?.id)
      .map((connection) => [connection.id, connection]),
  );
  const affected: Array<Record<string, any>> = [];
  const seen = new Set<string>();

  for (const usage of Array.isArray(usages) ? usages : []) {
    const connection = connectionById.get(usage?.connectionId);
    if (!connection || !requiresPasswordCredential(connection.protocol)) continue;
    const key = `${usage.connectionId}:${usage.relation || "connection"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    affected.push({
      ...usage,
      connectionName: usage.connectionName || connection.name || connection.id,
      protocol: connection.protocol,
    });
  }

  return affected;
}

export function buildCredentialTypeChangeImpact({
  credential,
  nextType,
  usages = [],
  connections = [],
}: {
  credential?: { id?: unknown; credType?: unknown } | null;
  nextType?: unknown;
  usages?: Array<Record<string, any>>;
  connections?: Array<Record<string, any>>;
}) {
  const changesType = credentialTypeChanged(credential, nextType);
  const affectsPasswordOnlyConnections =
    changesType && credential?.credType === "password" && nextType === "key";
  const affectedUsages = affectsPasswordOnlyConnections
    ? passwordOnlyCredentialUsages(usages, connections)
    : [];

  return {
    affectedUsages,
    needsConfirmation: affectedUsages.length > 0,
  };
}
