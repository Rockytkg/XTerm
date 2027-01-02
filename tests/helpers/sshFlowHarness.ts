import type { CatalogConnection } from "../../src/stores/connectionTypes.ts";
import type { SshConnectionFlow } from "../../src/stores/sshConnectionFlow.ts";
import type { HostKeyPromptController } from "../../src/stores/hostKeyPromptController.ts";
import { createSshCredentialPromptController } from "../../src/stores/sshCredentialPromptController.ts";
import { createPasswordSavePromptController } from "../../src/stores/passwordSavePromptController.ts";

export function createSshFlowHarness(
  connection: { id: string; protocol: string },
  {
    attemptCurrent = true,
    withPasswordSave = false,
    createFlow,
  }: {
    attemptCurrent?: boolean;
    withPasswordSave?: boolean;
    createFlow: (deps: unknown) => SshConnectionFlow;
  },
) {
  const getConnection = (id: string) =>
    id === connection.id ? (connection as unknown as CatalogConnection) : null;
  const sshCredentialPromptController = createSshCredentialPromptController({ getConnection });
  const passwordSavePromptController = withPasswordSave
    ? createPasswordSavePromptController({ getConnection })
    : undefined;
  const reconnects: unknown[][] = [];
  const refreshes: unknown[] = [];
  const flow = createFlow({
    connectionRuntime: { isCurrent: () => attemptCurrent },
    dispatchConnectionEvent: () => {},
    getConnection,
    getSessionInstance: () => ({ connectionId: connection.id }),
    hostKeyPromptController: {
      cancelPromptForConnection: () => {},
    } as unknown as HostKeyPromptController,
    ...(passwordSavePromptController ? { passwordSavePromptController } : {}),
    refreshConnectionList: async () => refreshes.push(true),
    reconnectSession: (...args: unknown[]) => reconnects.push(args),
    sshCredentialPromptController,
  });
  return {
    flow,
    controller: sshCredentialPromptController,
    passwordSave: passwordSavePromptController!,
    reconnects,
    refreshes,
  };
}
