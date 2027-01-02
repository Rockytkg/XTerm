import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { createSshFlowHarness } from "./helpers/sshFlowHarness.ts";
import { validateJumpHosts } from "../src/components/connection-dialog/jumpHosts.ts";
import type { JumpHostInput } from "../src/components/connection-dialog/jumpHosts.ts";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.ts";
import { createPasswordSavePromptController } from "../src/stores/passwordSavePromptController.ts";
import type { ConnectionDialogForm } from "../src/components/connection-dialog/connectionDialogModel.ts";
import type { CatalogConnection } from "../src/stores/connectionTypes.ts";
import type { SshConnectionFlow } from "../src/stores/sshConnectionFlow.ts";
import type {
  SshCredentialInput,
  SshCredentialPromptController,
} from "../src/stores/sshCredentialPromptController.ts";

register("./helpers/mockServiceRunnerLoader.ts", import.meta.url);

const { resetServiceRunnerState, resolveNext, serviceRunnerState, findPendingCommand } =
  await import("./helpers/mockServiceRunner.ts");
const { createSshConnectionFlow } = await import("../src/stores/sshConnectionFlow.ts");

test.beforeEach(resetServiceRunnerState);

const connectionRecord = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "conn-1",
    name: "lab",
    host: "10.0.0.1",
    protocol: "ssh",
    source: "profile",
    external: false,
    passwordSet: true,
    savedCredentialId: "",
    passwordPromptDismissed: false,
    ...overrides,
  }) as unknown as CatalogConnection;

const controllerFor = (c: CatalogConnection) =>
  createPasswordSavePromptController({ getConnection: (id) => (id === c.id ? c : null) });

function flowFor(connection: CatalogConnection, attemptCurrent = true) {
  const h = createSshFlowHarness(connection, {
    attemptCurrent,
    withPasswordSave: true,
    createFlow: (deps) => createSshConnectionFlow(deps as never),
  });
  return { controller: h.passwordSave, credentialPrompts: h.controller, flow: h.flow };
}

async function answerTemporary(
  credentialPrompts: SshCredentialPromptController,
  flow: SshConnectionFlow,
  input: SshCredentialInput,
) {
  credentialPrompts.setPromptForError(
    "conn-1",
    { code: "ssh_auth_rejected" },
    { attemptToken: 1, sessionId: "front-1" },
  );
  assert.equal(await flow.answerCredentialPrompt(input), true);
}

const openResp = (flow: SshConnectionFlow, payload: Record<string, unknown>) =>
  flow.handleOpenResponse("conn-1", payload, { attemptToken: 1, sessionId: "front-1" });
const connectSucceeded = (flow: SshConnectionFlow) =>
  openResp(flow, { status: "connected", sessionId: "backend-1" });

type SavedPayload = { credential: Record<string, unknown>; profile: Record<string, any> };

const nextPayload = async (command: string): Promise<SavedPayload> =>
  (await findPendingCommand(command)).payload as unknown as SavedPayload;

const STORED = {
  id: "conn-1",
  name: "lab",
  protocol: "ssh",
  password: "s3cret",
  options: {},
  details: { protocol: "ssh", authMethod: "password" },
};
const storedProfile = (overrides: Record<string, unknown> = {}) => ({ ...STORED, ...overrides });

// 成功保存的公共契约：创建 cred-1、绑定到连接并清掉本地连接密码，各用例只断言材料差异。
async function runSave(
  flow: SshConnectionFlow,
  name: string,
  overrides: Record<string, unknown> = {},
) {
  const answering = flow.saveConnectionCredential(name);
  resolveNext("connection_get", storedProfile(overrides));
  const create = (await nextPayload("credentials_create")).credential;
  resolveNext("credentials_create", { id: "cred-1" });
  const profile = (await nextPayload("connection_update")).profile;
  resolveNext("connection_update", null);
  assert.equal(await answering, true);
  assert.equal(profile.details.savedCredentialId, "cred-1");
  assert.deepEqual([profile.password, profile.clearPassword], [undefined, true]);
  return create;
}

test("prompt eligibility excludes unproven/transient/dismissed links but asks until answered", () => {
  const controller = controllerFor(connectionRecord());
  assert.equal(controller.maybePromptOnConnected("conn-1"), true);
  assert.equal(controller.maybePromptOnConnected("conn-1"), false);
  assert.ok(controller.answerPrompt());
  assert.equal(controller.passwordSavePrompt.value, null);

  const skipped = [
    { source: "transient" },
    { external: true },
    { savedCredentialId: "cred-9" },
    { passwordPromptDismissed: true },
    { passwordSet: false },
    { protocol: "serial" },
    { protocol: "telnet" },
    { protocol: "ssh", authMethod: "key" },
  ];
  for (const overrides of skipped) {
    assert.equal(
      controllerFor(connectionRecord(overrides)).maybePromptOnConnected("conn-1"),
      false,
      JSON.stringify(overrides),
    );
  }
  assert.equal(controllerFor(connectionRecord()).maybePromptOnConnected("unknown"), false);
  for (const protocol of ["ssh", "vnc", "rdp"]) {
    assert.equal(
      controllerFor(connectionRecord({ protocol })).maybePromptOnConnected("conn-1"),
      true,
      protocol,
    );
  }
});

test("built profile password semantics and jump host password serialization", () => {
  const form = { ...createProtocolDraft("ssh"), name: "lab", host: "host", user: "admin" };
  const build = () => buildConnectionProfile({ id: "conn-1", protocol: "ssh", form });
  for (const [pw, cleared] of [
    ["", true],
    ["  ", false],
    ["s3cret", false],
  ] as const) {
    form.password = pw;
    assert.deepEqual(
      [build().clearPassword, build().password],
      [cleared, cleared ? undefined : pw],
    );
  }

  const keyForm = { ...createProtocolDraft("ssh"), authMethod: "key", password: "stale" };
  const sshKey = buildConnectionProfile({ id: "conn-1", protocol: "ssh", form: keyForm });
  assert.deepEqual([sshKey.password, sshKey.clearPassword], [undefined, true]);
  assert.equal("passwordPromptDismissed" in sshKey.options, false);

  const jump = buildConnectionProfile({
    id: "conn-1",
    protocol: "ssh",
    form: {
      ...createProtocolDraft("ssh"),
      jumpHosts: [{ source: "manual", host: "bastion", user: "ops", password: "hop-secret" }],
    } as unknown as Partial<ConnectionDialogForm>,
  });
  const hop = jump.details.jumpHosts![0];
  assert.deepEqual([hop.password, hop.savedCredentialId], ["hop-secret", undefined]);
});

test("open funnel prompts on connected except stale attempts or VNC passthrough before RFB auth", () => {
  const { controller, flow } = flowFor(connectionRecord());
  openResp(flow, { awaiting: "hostKeyChallenge" });
  assert.equal(controller.passwordSavePrompt.value as unknown, null);
  connectSucceeded(flow);
  assert.equal(controller.passwordSavePrompt.value?.connectionId, "conn-1");

  const stale = flowFor(connectionRecord(), false);
  connectSucceeded(stale.flow);
  assert.equal(stale.controller.passwordSavePrompt.value, null);

  for (const authPassthrough of [true, false]) {
    const vnc = flowFor(connectionRecord({ protocol: "vnc" }));
    openResp(vnc.flow, {
      status: "connected",
      sessionId: "backend-1",
      vncBridge: { authPassthrough },
    });
    assert.equal(Boolean(vnc.controller.passwordSavePrompt.value), !authPassthrough);
    if (authPassthrough) {
      assert.equal(vnc.flow.promoteProvenCredential("conn-1", "front-1"), true);
      assert.equal(vnc.controller.passwordSavePrompt.value?.connectionId, "conn-1");
    }
  }
});

test("proven temporary candidates prompt once and reset or survive per next open override", async () => {
  const candidate = { authMethod: "password", username: "root", password: "pw" };
  for (const [keepOnRetry, expected] of [
    [false, null],
    [true, "conn-1"],
  ] as const) {
    const f = flowFor(connectionRecord({ passwordSet: false }));
    await answerTemporary(f.credentialPrompts, f.flow, candidate);
    f.flow.prepareOpenOptions(
      "conn-1",
      keepOnRetry
        ? { attemptToken: 1, sessionId: "front-1", sshCredential: candidate }
        : { attemptToken: 2, sessionId: "front-1" },
    );
    connectSucceeded(f.flow);
    assert.equal(f.controller.passwordSavePrompt.value?.connectionId ?? null, expected);
  }
});

test("proven key, password and VNC passthrough material saves into credentials", async () => {
  const cases = [
    [
      { authMethod: "key" },
      { authMethod: "key", username: "root", privateKey: "KEY-DATA", passphrase: "pp" },
      { password: "", details: { protocol: "ssh", authMethod: "key" } },
      ["key", "KEY-DATA", "pp", undefined],
    ],
    [
      {},
      { authMethod: "password", username: "root", password: "new-secret" },
      { password: "old-secret" },
      ["password", undefined, undefined, "new-secret"],
    ],
  ] as const;
  for (const [overrides, input, stored, expected] of cases) {
    const f = flowFor(connectionRecord(overrides));
    await answerTemporary(f.credentialPrompts, f.flow, { ...input });
    connectSucceeded(f.flow);
    const created = await runSave(f.flow, "凭证", stored);
    assert.deepEqual(
      [created.credType, created.privateKey, created.passphrase, created.password],
      expected,
    );
    assert.equal(f.controller.passwordSavePrompt.value, null);
  }

  const vnc = flowFor(connectionRecord({ protocol: "vnc", passwordSet: false }));
  vnc.credentialPrompts.setPromptForError(
    "conn-1",
    { code: "vnc_auth_failed" },
    { attemptToken: 1, sessionId: "front-1", onAnswer: async () => {} },
  );
  assert.equal(
    await vnc.flow.answerCredentialPrompt({ authMethod: "password", password: "view-pass" }),
    true,
  );
  assert.equal(vnc.flow.promoteProvenCredential("conn-1", "front-1"), true);
  assert.equal(
    (await runSave(vnc.flow, "", { protocol: "vnc", password: null })).password,
    "view-pass",
  );
});

test("saveConnectionCredential name fallback, empty vs missing password and opt-out semantics", async () => {
  for (const [inputName, expectedName] of [
    ["  机房交换机  ", "机房交换机"],
    ["   ", "lab"],
  ]) {
    const { controller, flow } = flowFor(connectionRecord());
    controller.maybePromptOnConnected("conn-1");
    const created = await runSave(flow, inputName);
    assert.deepEqual([created.name, created.password], [expectedName, "s3cret"]);
    assert.equal(controller.passwordSavePrompt.value, null);
  }

  const emptyPw = flowFor(connectionRecord());
  emptyPw.controller.maybePromptOnConnected("conn-1");
  assert.equal((await runSave(emptyPw.flow, "空口令", { password: "" })).password, "");

  resetServiceRunnerState();
  const missingPw = flowFor(connectionRecord());
  missingPw.controller.maybePromptOnConnected("conn-1");
  const pending = missingPw.flow.saveConnectionCredential("x");
  resolveNext("connection_get", storedProfile({ password: null }));
  assert.equal(await pending, false);
  assert.equal(serviceRunnerState.calls.includes("credentials_create"), false);

  for (const optOut of [false, true]) {
    resetServiceRunnerState();
    const f = flowFor(connectionRecord());
    f.controller.maybePromptOnConnected("conn-1");
    const keeping = f.flow.keepConnectionCredentialLocal(optOut);
    if (!optOut) {
      assert.equal(keeping, true);
      assert.deepEqual(serviceRunnerState.calls, []);
      assert.equal(f.controller.maybePromptOnConnected("conn-1"), true);
      continue;
    }
    resolveNext("connection_get", storedProfile());
    assert.equal(
      (await nextPayload("connection_update")).profile.options.passwordPromptDismissed,
      true,
    );
    resolveNext("connection_update", null);
    assert.equal(await keeping, true);
    assert.equal(serviceRunnerState.calls.includes("credentials_create"), false);
  }
});

test("queued save prompts recheck profile state and respect session ownership", () => {
  const linked = new Set<string>();
  const controller = createPasswordSavePromptController({
    getConnection: (id: string) =>
      connectionRecord({ id, savedCredentialId: linked.has(id) ? "saved" : "" }),
  });
  controller.maybePromptOnConnected("a", "first");
  controller.maybePromptOnConnected("b", "second");
  controller.maybePromptOnConnected("c", "third");
  linked.add("b");
  assert.equal(controller.cancelPromptForConnection("a", "sibling"), false);
  assert.equal(controller.answerPrompt()?.connectionId, "a");
  assert.equal(controller.answerPrompt()?.connectionId, "c");
  assert.equal(controller.answerPrompt(), null);
});

test("validateJumpHosts checks hop credentials, ports and key material without rejecting empty password", () => {
  const first = { host: "gateway", user: "tester", password: "" };
  const cases: Array<[JumpHostInput, string | null]> = [
    [{ ...first, port: "22" }, null],
    [{ ...first, port: "65536" }, "portInvalid"],
    [{ connectionId: "target" }, "jumpHostSelfReference"],
    [{ ...first, savedCredentialId: "missing" }, "jumpHostCredentialRequired"],
    [{ host: "gateway", user: "root", authMethod: "key" }, "keyRequired"],
    [
      { host: "gateway", user: "root", authMethod: "key", privateKey: "key", keyPassphrase: "" },
      null,
    ],
  ];
  for (const [hop, key] of cases)
    assert.equal(validateJumpHosts([first, hop], [], "target", [])?.key ?? null, key);
});
