import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import {
  createSshCredentialPromptController,
  isCredentialPromptError,
} from "../src/stores/sshCredentialPromptController.ts";
import type { CatalogConnection } from "../src/stores/connectionTypes.ts";
import { createSshFlowHarness } from "./helpers/sshFlowHarness.ts";

register("./helpers/mockServiceRunnerLoader.ts", import.meta.url);

const { resetServiceRunnerState, resolveNext, serviceRunnerState, findPendingCommand } =
  await import("./helpers/mockServiceRunner.ts");
const { createSshConnectionFlow } = await import("../src/stores/sshConnectionFlow.ts");

function createCredentialFlow(connection: { id: string; protocol: string }) {
  return createSshFlowHarness(connection, {
    createFlow: (deps) => createSshConnectionFlow(deps as never),
  });
}

const vncOpenErr = (flow: ReturnType<typeof createSshFlowHarness>["flow"]) =>
  flow.handleOpenError("vnc-connection", { code: "vnc_auth_failed" }, { sessionId: "vnc-session" });

const vncConnection = (savedCredentialId: string) => ({
  id: "vnc-connection",
  protocol: "vnc",
  name: "desktop",
  host: "vnc.local",
  port: "5900",
  user: "",
  authMethod: "password",
  savedCredentialId,
  source: "profile",
});

const BASE_INPUT = {
  authMethod: "password",
  password: "new-secret",
  privateKey: "",
  passphrase: "",
};
const passwordInput = (username = "", credentialPersistence = "temporary") => ({
  ...BASE_INPUT,
  username,
  credentialPersistence,
});

function fullVncProfile(savedCredentialId?: string) {
  const details = { protocol: "vnc", authMethod: "password", savedCredentialId, viewOnly: true };
  const options = { runtimeMetrics: false, terminalType: "xterm-256color" };
  return { id: "vnc-connection", protocol: "vnc", name: "desktop", options, details };
}

const pendingEntry = (command: string) => findPendingCommand(command);

const steps = async (items: Array<[string, unknown]>) => {
  for (const [command, value] of items) {
    await pendingEntry(command);
    resolveNext(command, value);
  }
};

test.beforeEach(resetServiceRunnerState);

test("credential error codes and prompt options stay protocol-specific and normalize once", () => {
  const errorCases: Array<[string, string, boolean]> = [
    ["vnc_auth_failed", "vnc", true],
    ["vnc_auth_failed", "rdp", false],
    ["rdp_username_required", "rdp", true],
    ["rdp_connect_failed", "rdp", false],
    ["jump_auth_rejected", "ssh", false],
    ["jump_key_invalid", "ssh", false],
    ["jump_auth_failed", "ssh", false],
    ["ssh_auth_rejected", "ssh", true],
  ];
  for (const [code, protocol, expected] of errorCases)
    assert.equal(isCredentialPromptError({ code }, protocol), expected);

  const connections: Record<string, unknown> = {
    "vnc-connection": {
      id: "vnc-connection",
      protocol: "vnc",
      port: "5901",
      savedCredentialId: "cred-1",
    },
    "rdp-connection": { id: "rdp-connection", protocol: "rdp", savedCredentialId: "cred-2" },
    "ssh-conn": { id: "ssh-conn", protocol: "ssh", source: "saved" },
  };
  const controller = createSshCredentialPromptController({
    getConnection: (id) => connections[id] as CatalogConnection,
  });

  controller.setPromptForError("vnc-connection", { code: "vnc_auth_required" });
  const missing = controller.sshCredentialPrompt.value!;
  assert.deepEqual(
    [missing.reason, missing.usernameRequired, missing.canUpdateCredential],
    ["missing", false, false],
  );
  controller.setPromptForError("vnc-connection", { code: "vnc_auth_failed" });
  assert.equal(controller.sshCredentialPrompt.value!.canUpdateCredential, true);

  controller.setPromptForError("rdp-connection", { code: "rdp_username_required" });
  assert.equal(controller.answerPrompt()!.connectionId, "vnc-connection");
  const rdp = controller.sshCredentialPrompt.value!;
  assert.deepEqual([rdp.usernameRequired, rdp.connection.port], [true, "3389"]);

  controller.setPromptForError("ssh-conn", { code: "SSH_AUTH_REJECTED", detail: "denied" });
  assert.equal(controller.answerPrompt()!.connectionId, "rdp-connection");
  const ssh = controller.sshCredentialPrompt.value!;
  assert.deepEqual(
    [ssh.error.code, ssh.error.detail, ssh.reason],
    ["ssh_auth_rejected", "denied", "rejected"],
  );
});

test("vnc/rdp temporary answers reconnect with protocol option; passthrough VNC answers desktop", async () => {
  for (const protocol of ["vnc", "rdp"]) {
    const { controller, flow, reconnects } = createCredentialFlow({
      id: `${protocol}-c`,
      protocol,
    });
    const sessionId = `${protocol}-session`;
    assert.equal(
      flow.handleOpenError(
        `${protocol}-c`,
        { code: `${protocol}_auth_failed` },
        { attemptToken: 7, sessionId },
      ),
      true,
    );
    assert.equal(controller.sshCredentialPrompt.value!.attemptToken, 7);
    assert.equal(await flow.answerCredentialPrompt(passwordInput("admin")), true);
    assert.deepEqual(reconnects, [[sessionId, { [`${protocol}Password`]: "new-secret" }]]);
    assert.equal(controller.sshCredentialPrompt.value, null);
  }

  const vnc = createCredentialFlow({ id: "vnc-c", protocol: "vnc" });
  const answers: unknown[] = [];
  const onAnswer = (input: unknown) => answers.push(input);
  assert.equal(
    vnc.flow.requestCredentialPrompt(
      "vnc-session",
      { code: "vnc_auth_failed" },
      { onAnswer, usernameRequired: true },
    ),
    true,
  );
  assert.deepEqual(
    [
      vnc.controller.sshCredentialPrompt.value!.onAnswer,
      vnc.controller.sshCredentialPrompt.value!.usernameRequired,
    ],
    [onAnswer, true],
  );
  assert.equal(await vnc.flow.answerCredentialPrompt(passwordInput("operator")), true);
  assert.deepEqual([answers, vnc.reconnects], [[passwordInput("operator")], []]);
});

test("createNew/updateExisting persistence link credentials and reconnect without losing profile fields", async () => {
  const createFlow = createCredentialFlow(vncConnection("old-credential"));
  vncOpenErr(createFlow.flow);
  const creating = createFlow.flow.answerCredentialPrompt(passwordInput("", "createNew"));
  const profile = fullVncProfile("old-credential");
  await steps([
    ["credentials_create", { id: "new-credential" }],
    ["connection_get", profile],
  ]);
  const update = (await pendingEntry("connection_update")).payload as {
    profile: Record<string, unknown>;
  };
  assert.deepEqual(update.profile.options, profile.options);
  assert.deepEqual(update.profile.details, {
    ...profile.details,
    savedCredentialId: "new-credential",
  });
  assert.deepEqual([update.profile.password, update.profile.clearPassword], [undefined, true]);
  resolveNext("connection_update", null);
  assert.equal(await creating, true);
  assert.deepEqual([createFlow.reconnects, createFlow.refreshes], [[["vnc-session"]], [true]]);

  resetServiceRunnerState();
  const updateFlow = createCredentialFlow(vncConnection("credential-1"));
  vncOpenErr(updateFlow.flow);
  const updating = updateFlow.flow.answerCredentialPrompt(passwordInput("", "updateExisting"));
  const credential = { id: "credential-1", credType: "password" };
  await steps([
    ["credentials_list", [credential]],
    ["credentials_usages", []],
    ["workspace_bootstrap", { connections: [vncConnection("credential-1")] }],
    ["credentials_list", [credential]],
    ["credentials_update", { id: "credential-1" }],
    ["connection_get", fullVncProfile("credential-1")],
  ]);
  assert.equal(await updating, true);
  assert.deepEqual([updateFlow.reconnects, updateFlow.refreshes], [[["vnc-session"]], [true]]);
  assert.equal(serviceRunnerState.calls.includes("connection_update"), false);
  assert.deepEqual(serviceRunnerState.pending, []);
});
