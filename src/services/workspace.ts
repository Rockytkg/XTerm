import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";
import { createSingleFlight } from "./ipc/singleFlight.ts";
import type { ConnectionListItem, ConnectionProfile } from "../stores/connectionTypes.ts";

export interface WorkspaceBootstrap {
  connections?: ConnectionListItem[];
  activeSessions?: string[];
  tabs?: Array<Record<string, any>>;
  [key: string]: any;
}

const workspaceLogger = createLogger("frontend.workspace.service");

const runWorkspaceRequest = createServiceRunner({
  logger: workspaceLogger,
  module: "workspace",
});

const loadBootstrapSingleFlight = createSingleFlight<WorkspaceBootstrap>(() =>
  runWorkspaceRequest<WorkspaceBootstrap>("workspace_bootstrap", undefined, {
    action: "workspace.bootstrap",
    level: "info",
  }),
);

export function loadWorkspaceBootstrap(): Promise<WorkspaceBootstrap> {
  return loadBootstrapSingleFlight();
}

export function getConnection(id: string): Promise<ConnectionProfile> {
  return runWorkspaceRequest(
    "connection_get",
    { id },
    {
      action: "connection.get",
      level: "debug",
      successLevel: "debug",
      context: { connectionId: id },
      summarizePayload: () => ({ connectionId: id }),
    },
  );
}

export function createConnection(profile: Record<string, any>): Promise<string> {
  return runWorkspaceRequest<string>(
    "connection_create",
    { profile },
    {
      action: "connection.create",
      context: {
        protocol: profile?.protocol,
        connectionName: profile?.name,
      },
      summarizePayload: () => ({
        id: profile?.id,
        name: profile?.name,
        protocol: profile?.protocol,
        host: profile?.host,
        port: profile?.port,
        user: profile?.user,
      }),
    },
  );
}

export function updateConnectionProfile(
  id: string,
  profile: Record<string, any>,
): Promise<Record<string, any>> {
  return runWorkspaceRequest(
    "connection_update",
    { id, profile },
    {
      action: "connection.update",
      context: {
        connectionId: id,
        protocol: profile?.protocol,
        connectionName: profile?.name,
      },
      summarizePayload: () => ({
        id,
        name: profile?.name,
        protocol: profile?.protocol,
        host: profile?.host,
        port: profile?.port,
        user: profile?.user,
      }),
    },
  );
}

export function reorderConnectionProfiles(order: string[]): Promise<unknown> {
  return runWorkspaceRequest(
    "connection_reorder",
    { order },
    {
      action: "connection.reorder",
      context: {
        count: order?.length ?? 0,
      },
      summarizePayload: () => ({
        count: order?.length ?? 0,
        order: Array.isArray(order) ? order.slice(0, 10) : [],
      }),
    },
  );
}

export function deleteConnection(id: string): Promise<unknown> {
  return runWorkspaceRequest(
    "connection_delete",
    { id },
    {
      action: "connection.delete",
      level: "warn",
      successLevel: "info",
      context: { connectionId: id },
      summarizePayload: () => ({ connectionId: id }),
    },
  );
}

export function setConnectionSavedCredential(
  connectionId: string,
  credentialId: string,
): Promise<unknown> {
  return runWorkspaceRequest(
    "connection_set_saved_credential",
    { link: { connectionId, credentialId } },
    {
      action: "connection.set_saved_credential",
      context: { connectionId, credentialId },
      summarizePayload: () => ({ connectionId, credentialId }),
    },
  );
}

export function clearConnectionSavedCredential(connectionId: string): Promise<unknown> {
  return runWorkspaceRequest(
    "connection_clear_saved_credential",
    { connectionId },
    {
      action: "connection.clear_saved_credential",
      level: "warn",
      successLevel: "info",
      context: { connectionId },
      summarizePayload: () => ({ connectionId }),
    },
  );
}
