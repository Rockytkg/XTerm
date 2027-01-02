import { loadCredentialUsages, loadCredentials } from "./credentials.ts";
import { loadWorkspaceBootstrap } from "./workspace.ts";
import { createSingleFlight } from "./ipc/singleFlight.ts";

import type { Credential, CredentialUsage } from "./credentials.ts";
import type { ConnectionListItem } from "../stores/connectionTypes.ts";

interface CredentialContext {
  credentials: Credential[];
  usages: CredentialUsage[];
  connections: ConnectionListItem[];
}

interface CredentialRelations {
  usages: CredentialUsage[];
  connections: ConnectionListItem[];
}

function normalizeList<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

export const loadCredentialContext = createSingleFlight<CredentialContext>(() =>
  Promise.all([loadCredentials(), loadCredentialUsages(), loadWorkspaceBootstrap()]).then(
    ([credentials, usages, workspace]) => ({
      credentials: normalizeList(credentials),
      usages: normalizeList(usages),
      connections: normalizeList(workspace?.connections),
    }),
  ),
);

export const loadCredentialRelations = createSingleFlight<CredentialRelations>(() =>
  Promise.all([loadCredentialUsages(), loadWorkspaceBootstrap()]).then(([usages, workspace]) => ({
    usages: normalizeList(usages),
    connections: normalizeList(workspace?.connections),
  })),
);
