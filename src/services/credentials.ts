import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";
import { createSingleFlight } from "./ipc/singleFlight.ts";

export interface Credential {
  id: string;
  name: string;
  credType: string;
}

export interface CredentialInput {
  id?: string;
  name?: string;
  credType?: string;
  [key: string]: any;
}

export interface CredentialUsage {
  credentialId: string;
  connectionId: string;
  connectionName: string;
  relation: string;
}

const credentialsLogger = createLogger("frontend.credentials.service");

const runCredentialRequest = createServiceRunner({
  logger: credentialsLogger,
  module: "credentials",
});

const loadCredentialsSingleFlight = createSingleFlight<Credential[]>(() =>
  runCredentialRequest<Credential[]>("credentials_list", undefined, {
    action: "credentials.list",
    level: "debug",
    successLevel: "debug",
  }).then((value) => (Array.isArray(value) ? value : [])),
);

const loadCredentialUsagesSingleFlight = createSingleFlight<CredentialUsage[]>(() =>
  runCredentialRequest<CredentialUsage[]>("credentials_usages", undefined, {
    action: "credentials.usages",
    level: "debug",
    successLevel: "debug",
  }).then((value) => (Array.isArray(value) ? value : [])),
);

export function loadCredentials(): Promise<Credential[]> {
  return loadCredentialsSingleFlight();
}

export function loadCredentialUsages(): Promise<CredentialUsage[]> {
  return loadCredentialUsagesSingleFlight();
}

function credentialContext(credential?: CredentialInput) {
  return {
    credentialId: credential?.id,
    credentialName: credential?.name,
    credentialType: credential?.credType,
  };
}

function summarizeCredential(credential?: CredentialInput) {
  return () => ({
    id: credential?.id,
    name: credential?.name,
    type: credential?.credType,
  });
}

export function createCredential(credential: CredentialInput): Promise<Credential> {
  return runCredentialRequest<Credential>(
    "credentials_create",
    { credential },
    {
      action: "credentials.create",
      context: credentialContext(credential),
      summarizePayload: summarizeCredential(credential),
    },
  );
}

export function choosePrivateKey(title?: string): Promise<string | null> {
  return runCredentialRequest<string | null>(
    "credentials_choose_private_key",
    { title },
    {
      action: "credentials.choose_private_key",
      summarizePayload: () => ({ title }),
    },
  );
}

export function updateCredential(credential: CredentialInput): Promise<Credential> {
  return runCredentialRequest<Credential>(
    "credentials_update",
    { credential },
    {
      action: "credentials.update",
      context: credentialContext(credential),
      summarizePayload: summarizeCredential(credential),
    },
  );
}

export function deleteCredential(credentialId: string): Promise<unknown> {
  return runCredentialRequest(
    "credentials_delete",
    { credentialId },
    {
      action: "credentials.delete",
      level: "warn",
      successLevel: "info",
      context: { credentialId },
      summarizePayload: () => ({ credentialId }),
    },
  );
}

export function clearCredentialReferences(credentialId: string): Promise<unknown> {
  return runCredentialRequest(
    "credentials_clear_references",
    { credentialId },
    {
      action: "credentials.clear_references",
      level: "warn",
      successLevel: "info",
      context: { credentialId },
      summarizePayload: () => ({ credentialId }),
    },
  );
}

export function deleteUnusedCredentials(): Promise<unknown> {
  return runCredentialRequest("credentials_delete_unused", undefined, {
    action: "credentials.delete_unused",
    level: "warn",
    successLevel: "info",
  });
}

export function reorderCredentials(order: string[]): Promise<unknown> {
  return runCredentialRequest(
    "credentials_reorder",
    { order },
    {
      action: "credentials.reorder",
      context: { count: Array.isArray(order) ? order.length : 0 },
      summarizePayload: () => ({ count: Array.isArray(order) ? order.length : 0 }),
    },
  );
}
