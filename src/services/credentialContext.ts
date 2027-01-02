import { loadCredentialUsages, loadCredentials } from "./credentials.ts";
import { loadWorkspaceBootstrap } from "./workspace.ts";
import { createSingleFlight } from "./ipc/singleFlight.ts";

export interface CredentialContext {
  credentials: any;
  usages: any;
  connections: any;
}

export interface CredentialRelations {
  usages: any;
  connections: any;
}

function normalizeList<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

const loadContextSingleFlight = createSingleFlight<CredentialContext>(() =>
  Promise.all([loadCredentials(), loadCredentialUsages(), loadWorkspaceBootstrap()]).then(
    ([credentials, usages, workspace]) => ({
      credentials: normalizeList(credentials),
      usages: normalizeList(usages),
      connections: normalizeList(workspace?.connections),
    }),
  ),
);

const loadRelationsSingleFlight = createSingleFlight<CredentialRelations>(() =>
  Promise.all([loadCredentialUsages(), loadWorkspaceBootstrap()]).then(([usages, workspace]) => ({
    usages: normalizeList(usages),
    connections: normalizeList(workspace?.connections),
  })),
);

export function loadCredentialContext(): Promise<CredentialContext> {
  return loadContextSingleFlight();
}

export function loadCredentialRelations(): Promise<CredentialRelations> {
  return loadRelationsSingleFlight();
}
