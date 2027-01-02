import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.ts";
import { createPasswordSavePromptController } from "../src/stores/passwordSavePromptController.ts";
import type { PasswordSavePrompt } from "../src/stores/passwordSavePromptController.ts";
import type { ConnectionDialogForm } from "../src/components/connection-dialog/connectionDialogModel.ts";
import type { CatalogConnection, SessionInstance } from "../src/stores/connectionTypes.ts";
import type { SshConnectionFlow } from "../src/stores/sshConnectionFlow.ts";
import type { HostKeyPromptController } from "../src/stores/hostKeyPromptController.ts";
import { createSshCredentialPromptController } from "../src/stores/sshCredentialPromptController.ts";
import type {
  CredentialPromptContext,
  SshCredentialInput,
  SshCredentialPromptController,
} from "../src/stores/sshCredentialPromptController.ts";

register("./helpers/mockServiceRunnerLoader.ts", import.meta.url);

const { resetServiceRunnerState, resolveNext, serviceRunnerState } =
  await import("./helpers/mockServiceRunner.ts");
const { createSshConnectionFlow } = await import("../src/stores/sshConnectionFlow.ts");

test.beforeEach(() => {
  resetServiceRunnerState();
});

function connectionRecord(overrides: Record<string, unknown> = {}): CatalogConnection {
  return {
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
  } as unknown as CatalogConnection;
}

function controllerFor(connection: CatalogConnection) {
  return createPasswordSavePromptController({
    getConnection: (id) => (id === "conn-1" ? connection : null),
  });
}

test("prompts once for a persisted connection with an unsaved password", () => {
  const controller = controllerFor(connectionRecord());
  assert.equal(controller.maybePromptOnConnected("conn-1"), true);
  const prompt = controller.passwordSavePrompt.value!;
  assert.equal(prompt.connectionId, "conn-1");
  assert.equal(prompt.name, "lab");
  // 第二次（重连）不再弹出，直到用户作答。
  assert.equal(controller.maybePromptOnConnected("conn-1"), false);
});

test("skips transient, external, credential-linked and dismissed connections", () => {
  for (const overrides of [
    { source: "transient" },
    { external: true },
    { savedCredentialId: "cred-9" },
    { passwordPromptDismissed: true },
    { passwordSet: false },
  ]) {
    const controller = controllerFor(connectionRecord(overrides));
    assert.equal(controller.maybePromptOnConnected("conn-1"), false, JSON.stringify(overrides));
  }
  const controller = controllerFor(connectionRecord());
  assert.equal(controller.maybePromptOnConnected("unknown"), false);
});

test("never prompts for serial/telnet or unproven ssh key-auth connections", () => {
  // 串口/Telnet 的 open 成功与密码无关（带内登录代填），永不询问；
  // SSH 密钥模式没有刚验证的临时材料时，连接记录里只有加密空串占位，
  // 此时询问并保存会把 authMethod 翻转成空密码认证。
  for (const overrides of [
    { protocol: "serial" },
    { protocol: "telnet" },
    { protocol: "ssh", authMethod: "key" },
  ]) {
    const controller = controllerFor(connectionRecord(overrides));
    assert.equal(controller.maybePromptOnConnected("conn-1"), false, JSON.stringify(overrides));
  }
  // 空密码对 SSH/VNC/RDP 是合法认证材料，passwordSet 命中时照常询问。
  for (const protocol of ["ssh", "vnc", "rdp"]) {
    const controller = controllerFor(connectionRecord({ protocol }));
    assert.equal(controller.maybePromptOnConnected("conn-1"), true, protocol);
  }
});

test("ssh key-auth temporary credentials prompt once verified by open success", async () => {
  const { controller, credentialPrompts, flow } = flowFor(
    connectionRecord({ authMethod: "key", passwordSet: false }),
  );
  await answerTemporaryCredential(credentialPrompts, flow, {
    authMethod: "key",
    username: "root",
    privateKey: "KEY",
    passphrase: "p",
  });
  assert.equal(controller.passwordSavePrompt.value, null);
  connectSucceeded(flow);
  const prompt = controller.passwordSavePrompt.value as PasswordSavePrompt | null;
  assert.equal(prompt?.credType, "key");
  assert.deepEqual(prompt?.proven, {
    authMethod: "key",
    username: "root",
    privateKey: "KEY",
    passphrase: "p",
  });
  // 弹窗期间同连接重连不重复入队。
  assert.equal(controller.maybePromptOnConnected("conn-1"), false);
  controller.answerPrompt();

  // 已消费的材料不会在随后的普通重连里再次触发保存询问。
  connectSucceeded(flow);
  assert.equal(controller.passwordSavePrompt.value, null);
});

test("a proven temporary password prompts via explicit candidate even without connection password", () => {
  const controller = controllerFor(connectionRecord({ passwordSet: false }));
  const candidate = { authMethod: "password", username: "root", password: "pw" };
  assert.equal(controller.maybePromptOnConnected("conn-1"), false);
  assert.equal(controller.maybePromptOnConnected("conn-1", "conn-1", candidate), true);
  assert.equal(
    (controller.passwordSavePrompt.value as PasswordSavePrompt | null)?.credType,
    "password",
  );
  assert.equal(controller.answerPrompt()?.proven?.password, "pw");
  assert.equal(controller.maybePromptOnConnected("conn-1"), false);
});

test("temporary candidate is dropped when the next attempt does not use an override", async () => {
  const { controller, credentialPrompts, flow } = flowFor(connectionRecord({ passwordSet: false }));
  await answerTemporaryCredential(credentialPrompts, flow, {
    authMethod: "password",
    username: "root",
    password: "pw",
  });
  // 下一次未携带凭证覆盖的新尝试作废候选材料，open 成功也不再弹保存。
  flow.prepareOpenOptions("conn-1", { sessionId: "front-1" });
  connectSucceeded(flow);
  assert.equal(controller.passwordSavePrompt.value, null);
});

test("answerPrompt clears the pending prompt", () => {
  const controller = controllerFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");
  assert.ok(controller.answerPrompt());
  assert.equal(controller.passwordSavePrompt.value, null);
});

test("draft restores the connection-scoped password for editing", () => {
  const draft = createProtocolDraft("ssh", {
    name: "lab",
    host: "10.0.0.1",
    port: "22",
    user: "root",
    password: "s3cret",
    details: { protocol: "ssh", authMethod: "password" },
  });
  assert.equal(draft.password, "s3cret");
});

test("built profile carries the connection-scoped password", () => {
  const form = {
    ...createProtocolDraft("ssh"),
    name: "lab",
    host: "10.0.0.1",
    port: 22,
    user: "root",
    password: "s3cret",
  };
  const profile = buildConnectionProfile({
    id: "conn-1",
    protocol: "ssh",
    form,
  });
  assert.equal(profile.password, "s3cret");
  // "是否保存到凭证管理"的状态迁移由后端 connection_update 负责
  // （未携带=保留、密码变更=复位），前端构建 profile 时不越权设置。
  assert.equal("passwordPromptDismissed" in profile.options, false);
});

test("ssh key mode never keeps a connection password", () => {
  const form = {
    ...createProtocolDraft("ssh"),
    name: "lab",
    host: "10.0.0.1",
    port: 22,
    user: "root",
    authMethod: "key",
    privateKey: "KEY",
    password: "stale-password",
  };
  const profile = buildConnectionProfile({
    id: "conn-1",
    protocol: "ssh",
    form,
  });
  assert.equal(profile.password, undefined);
  assert.equal(profile.clearPassword, true);
});

test("connection forms clear blank passwords and preserve whitespace", () => {
  for (const protocol of ["ssh", "telnet", "serial", "vnc", "rdp"] as const) {
    const form = { ...createProtocolDraft(protocol), name: "lab", host: "host", user: "admin" };
    const build = () => buildConnectionProfile({ id: "conn", protocol, form });
    form.password = "";
    assert.equal(build().clearPassword, true);
    assert.equal(build().password, undefined);
    form.password = "  ";
    assert.equal(build().password, "  ");
  }
});

test("manual jump hops carry their password on the hop", () => {
  const form = {
    ...createProtocolDraft("ssh"),
    name: "lab",
    host: "10.0.0.2",
    port: 22,
    user: "root",
    password: "s3cret",
    jumpHosts: [
      {
        source: "manual",
        host: "bastion.local",
        port: "22",
        user: "ops",
        authMethod: "password",
        savedCredentialId: "",
        password: "hop-secret",
      },
    ],
  };
  const profile = buildConnectionProfile({
    id: "conn-1",
    protocol: "ssh",
    form: form as unknown as Partial<ConnectionDialogForm>,
  });
  assert.equal(profile.details.jumpHosts!.length, 1);
  assert.equal(profile.details.jumpHosts![0].password, "hop-secret");
  assert.equal(profile.details.jumpHosts![0].savedCredentialId, undefined);
});

// ── 首连"保存到凭证管理"询问：打开与 host-key 认证两条成功路径的统一入口 ──

function flowFor(
  connection: CatalogConnection,
  { attemptCurrent = true }: { attemptCurrent?: boolean } = {},
) {
  const getConnection = (id: string) => (id === connection.id ? connection : null);
  const controller = createPasswordSavePromptController({ getConnection });
  const credentialPrompts = createSshCredentialPromptController({ getConnection });
  const flow = createSshConnectionFlow({
    connectionRuntime: { isCurrent: () => attemptCurrent },
    dispatchConnectionEvent: () => {},
    getConnection,
    getSessionInstance: (id: string) =>
      id === "front-1" ? ({ connectionId: connection.id } as unknown as SessionInstance) : null,
    hostKeyPromptController: {
      cancelPromptForConnection: () => {},
    } as unknown as HostKeyPromptController,
    passwordSavePromptController: controller,
    refreshConnectionList: async () => {},
    reconnectSession: (() => {}) as unknown as (sessionId: string) => boolean,
    sshCredentialPromptController: credentialPrompts,
  });
  return { controller, credentialPrompts, flow };
}

// 凭证弹窗"临时使用"作答（默认 persistence=temporary）→ 触发带覆盖的重连。
async function answerTemporaryCredential(
  credentialPrompts: SshCredentialPromptController,
  flow: SshConnectionFlow,
  input: SshCredentialInput,
  context: CredentialPromptContext = {},
) {
  credentialPrompts.setPromptForError(
    "conn-1",
    { code: "ssh_auth_rejected" },
    { attemptToken: 1, sessionId: "front-1", ...context },
  );
  assert.equal(await flow.answerCredentialPrompt(input), true);
}

function connectSucceeded(flow: SshConnectionFlow) {
  flow.handleOpenResponse(
    "conn-1",
    { status: "connected", sessionId: "backend-1" },
    { attemptToken: 1, sessionId: "front-1" },
  );
}

type PendingPayload = {
  credential: Record<string, unknown>;
  profile: {
    details: Record<string, unknown>;
    options: Record<string, unknown>;
    password?: unknown;
    clearPassword?: boolean;
  };
};

async function nextPending(command: string): Promise<{ command: string; payload: PendingPayload }> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const entry = serviceRunnerState.pending.find((item) => item.command === command);
    if (entry) return entry as { command: string; payload: PendingPayload };
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`service ${command} was not requested`);
}

function storedProfile(overrides = {}) {
  return {
    id: "conn-1",
    protocol: "ssh",
    name: "lab",
    host: "10.0.0.1",
    port: 22,
    user: "root",
    password: "s3cret",
    options: {},
    details: { protocol: "ssh", authMethod: "password" },
    ...overrides,
  };
}

test("connected responses prompt through the shared open/authenticate funnel", () => {
  const { controller, flow } = flowFor(connectionRecord());
  // 首连必经 host-key 挑战：挑战响应不弹窗。
  flow.handleOpenResponse(
    "conn-1",
    { awaiting: "hostKeyChallenge" },
    { attemptToken: 1, sessionId: "front-1" },
  );
  assert.equal(controller.passwordSavePrompt.value, null);
  // host-key 认证成功后的 connected 响应（与直连成功同一入口）必须弹窗。
  flow.handleOpenResponse(
    "conn-1",
    { status: "connected", sessionId: "backend-1" },
    { attemptToken: 1, sessionId: "front-1" },
  );
  assert.equal(
    (controller.passwordSavePrompt.value as PasswordSavePrompt | null)?.connectionId,
    "conn-1",
  );
  assert.equal((controller.passwordSavePrompt.value as PasswordSavePrompt | null)?.name, "lab");
});

test("stale attempts never raise the save prompt", () => {
  const { controller, flow } = flowFor(connectionRecord(), { attemptCurrent: false });
  flow.handleOpenResponse(
    "conn-1",
    { status: "connected", sessionId: "backend-1" },
    { attemptToken: 1, sessionId: "front-1" },
  );
  assert.equal(controller.passwordSavePrompt.value, null);
});

test("VNC passthrough defers the prompt until the RFB connect report", () => {
  const connection = connectionRecord({ protocol: "vnc" });
  const { controller, flow } = flowFor(connection);
  // 透传模式：open 返回 connected 只代表回环桥就绪，不能弹。
  flow.handleOpenResponse(
    "conn-1",
    { status: "connected", sessionId: "backend-1", vncBridge: { authPassthrough: true } },
    { attemptToken: 1, sessionId: "front-1" },
  );
  assert.equal(controller.passwordSavePrompt.value, null);
  // VNC 面板在 RFB connect（认证成功）后回报，此刻才弹。
  assert.equal(flow.promoteProvenCredential("conn-1", "front-1"), true);
  assert.equal(
    (controller.passwordSavePrompt.value as PasswordSavePrompt | null)?.connectionId,
    "conn-1",
  );
});

test("terminated VNC connects prompt right away without the RFB report", () => {
  const connection = connectionRecord({ protocol: "vnc" });
  const { controller, flow } = flowFor(connection);
  flow.handleOpenResponse(
    "conn-1",
    { status: "connected", sessionId: "backend-1", vncBridge: { authPassthrough: false } },
    { attemptToken: 1, sessionId: "front-1" },
  );
  assert.equal(
    (controller.passwordSavePrompt.value as PasswordSavePrompt | null)?.connectionId,
    "conn-1",
  );
});

test("saving uses the credential name typed in the dialog", async () => {
  const { controller, flow } = flowFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");

  const answering = flow.saveConnectionCredential("  机房交换机  ");
  resolveNext("connection_get", storedProfile());
  const create = await nextPending("credentials_create");
  assert.equal(create.payload.credential.name, "机房交换机");
  assert.equal(create.payload.credential.password, "s3cret");
  resolveNext("credentials_create", { id: "cred-1" });
  await nextPending("connection_update");
  resolveNext("connection_update", null);

  assert.equal(await answering, true);
  assert.equal(controller.passwordSavePrompt.value, null);
});

test("an empty credential name falls back to the connection name", async () => {
  const { controller, flow } = flowFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");

  const answering = flow.saveConnectionCredential("   ");
  resolveNext("connection_get", storedProfile());
  const create = await nextPending("credentials_create");
  assert.equal(create.payload.credential.name, "lab");
  resolveNext("credentials_create", { id: "cred-1" });
  await nextPending("connection_update");
  resolveNext("connection_update", null);

  assert.equal(await answering, true);
});

test("an empty protocol-auth password is saved as an empty credential password", async () => {
  const { controller, flow } = flowFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");

  // 空串是合法认证材料（PermitEmptyPasswords、VNC 空口令等），必须照常保存。
  const answering = flow.saveConnectionCredential("空口令主机");
  resolveNext("connection_get", storedProfile({ password: "" }));
  const create = await nextPending("credentials_create");
  assert.equal(create.payload.credential.password, "");
  resolveNext("credentials_create", { id: "cred-1" });
  const update = await nextPending("connection_update");
  assert.equal(update.payload.profile.details.savedCredentialId, "cred-1");
  resolveNext("connection_update", null);

  assert.equal(await answering, true);
});

test("a profile carrying no password at all is not saved", async () => {
  const { controller, flow } = flowFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");

  // null/undefined 才是"无密码"（密文损坏降级等）：静默放弃，不建空凭证。
  const answering = flow.saveConnectionCredential("x");
  resolveNext("connection_get", storedProfile({ password: null }));
  assert.equal(await answering, false);
  assert.equal(serviceRunnerState.calls.includes("credentials_create"), false);
});

test("keeping the password local without opt-out asks again on the next connect", async () => {
  const { controller, flow } = flowFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");

  // 未勾选"不再询问"：只关闭本次弹窗，不发任何后端请求。
  assert.equal(flow.keepConnectionCredentialLocal(false), true);
  assert.equal(controller.passwordSavePrompt.value, null);
  assert.deepEqual(serviceRunnerState.calls, []);

  // 下次连接成功仍默认弹出。
  assert.equal(controller.maybePromptOnConnected("conn-1"), true);
});

test("opting out persists the dismissed flag on the connection", async () => {
  const { controller, flow } = flowFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");

  const answering = flow.keepConnectionCredentialLocal(true);
  resolveNext("connection_get", storedProfile());
  const update = await nextPending("connection_update");
  assert.equal(update.payload.profile.options.passwordPromptDismissed, true);
  resolveNext("connection_update", null);

  assert.equal(await answering, true);
  assert.equal(controller.passwordSavePrompt.value, null);
  assert.equal(serviceRunnerState.calls.includes("credentials_create"), false);
});

// ── 临时凭证材料：成功验证后可提升为密码/密钥凭证 ──

test("a temporarily retried key is offered and saved as a key credential", async () => {
  // 密钥模式无凭证的连接只有"临时输入"这一条成功路径：材料来自弹窗输入。
  const { controller, credentialPrompts, flow } = flowFor(connectionRecord({ authMethod: "key" }));
  await answerTemporaryCredential(credentialPrompts, flow, {
    username: "root",
    authMethod: "key",
    privateKey: "KEY-DATA",
    passphrase: "pp",
  });
  // 重连成功前材料未验证，不弹。
  assert.equal(controller.passwordSavePrompt.value, null);
  connectSucceeded(flow);
  assert.equal((controller.passwordSavePrompt.value as PasswordSavePrompt | null)?.credType, "key");

  const answering = flow.saveConnectionCredential("机房密钥");
  resolveNext(
    "connection_get",
    storedProfile({ password: "", details: { protocol: "ssh", authMethod: "key" } }),
  );
  const create = await nextPending("credentials_create");
  assert.equal(create.payload.credential.credType, "key");
  assert.equal(create.payload.credential.privateKey, "KEY-DATA");
  assert.equal(create.payload.credential.passphrase, "pp");
  assert.equal(create.payload.credential.password, undefined);
  assert.equal(create.payload.credential.name, "机房密钥");
  resolveNext("credentials_create", { id: "cred-1" });
  const update = await nextPending("connection_update");
  assert.equal(update.payload.profile.details.authMethod, "key");
  assert.equal(update.payload.profile.details.savedCredentialId, "cred-1");
  assert.equal(update.payload.profile.password, undefined);
  assert.equal(update.payload.profile.clearPassword, true);
  resolveNext("connection_update", null);

  assert.equal(await answering, true);
  assert.equal(controller.passwordSavePrompt.value, null);
});

test("a proven temporary password replaces the stale stored password on save", async () => {
  const { credentialPrompts, flow } = flowFor(connectionRecord());
  await answerTemporaryCredential(credentialPrompts, flow, {
    username: "root",
    authMethod: "password",
    password: "new-secret",
  });
  connectSucceeded(flow);

  const answering = flow.saveConnectionCredential("");
  // 连接记录上还是认证失败的旧密码：入库的必须是刚验证的新密码。
  resolveNext("connection_get", storedProfile({ password: "old-secret" }));
  const create = await nextPending("credentials_create");
  assert.equal(create.payload.credential.credType, "password");
  assert.equal(create.payload.credential.password, "new-secret");
  resolveNext("credentials_create", { id: "cred-1" });
  const update = await nextPending("connection_update");
  assert.equal(update.payload.profile.password, undefined);
  assert.equal(update.payload.profile.clearPassword, true);
  resolveNext("connection_update", null);

  assert.equal(await answering, true);
});

test("a direct open without credential override discards the unproven candidate", async () => {
  const connection = connectionRecord({ passwordSet: false });
  const { controller, credentialPrompts, flow } = flowFor(connection);
  await answerTemporaryCredential(credentialPrompts, flow, {
    username: "root",
    authMethod: "password",
    password: "maybe-wrong",
  });
  // 材料尚未被验证就发起了不带覆盖的新尝试：候选作废，之后成功也不弹。
  flow.prepareOpenOptions("conn-1", { attemptToken: 2, sessionId: "front-1" });
  connectSucceeded(flow);
  assert.equal(controller.passwordSavePrompt.value, null);
});

test("a credential retry keeps its candidate through the retry open", async () => {
  const connection = connectionRecord({ passwordSet: false });
  const { controller, credentialPrompts, flow } = flowFor(connection);
  await answerTemporaryCredential(credentialPrompts, flow, {
    username: "root",
    authMethod: "password",
    password: "pw",
  });
  // 带凭证覆盖的重连保留候选到成功转正。
  flow.prepareOpenOptions("conn-1", {
    attemptToken: 1,
    sessionId: "front-1",
    sshCredential: { authMethod: "password", username: "root", password: "pw" },
  });
  connectSucceeded(flow);
  assert.equal(
    (controller.passwordSavePrompt.value as PasswordSavePrompt | null)?.connectionId,
    "conn-1",
  );
});

test("VNC passthrough offers the password typed into the RFB session", async () => {
  const connection = connectionRecord({ protocol: "vnc", passwordSet: false });
  const { controller, credentialPrompts, flow } = flowFor(connection);
  // 透传模式的凭证弹窗经 onAnswer 把密码回喂给 noVNC，而不是重连。
  credentialPrompts.setPromptForError(
    "conn-1",
    { code: "vnc_auth_failed" },
    { attemptToken: 1, sessionId: "front-1", usernameRequired: false, onAnswer: async () => {} },
  );
  assert.equal(
    await flow.answerCredentialPrompt({ authMethod: "password", password: "view-pass" }),
    true,
  );
  // RFB connect（认证成功）后才弹，材料就是面板里验证过的密码。
  assert.equal(flow.promoteProvenCredential("conn-1", "front-1"), true);
  assert.equal(
    (controller.passwordSavePrompt.value as PasswordSavePrompt | null)?.credType,
    "password",
  );

  const answering = flow.saveConnectionCredential("");
  resolveNext(
    "connection_get",
    storedProfile({
      protocol: "vnc",
      user: "",
      password: null,
      details: { protocol: "vnc", authMethod: "password" },
    }),
  );
  const create = await nextPending("credentials_create");
  assert.equal(create.payload.credential.password, "view-pass");
  resolveNext("credentials_create", { id: "cred-1" });
  const update = await nextPending("connection_update");
  assert.equal(update.payload.profile.details.savedCredentialId, "cred-1");
  assert.equal(update.payload.profile.password, undefined);
  assert.equal(update.payload.profile.clearPassword, true);
  resolveNext("connection_update", null);

  assert.equal(await answering, true);
});

test("queued save prompts recheck profile state and respect session ownership", () => {
  const linked = new Set();
  const controller = createPasswordSavePromptController({
    getConnection: (id: string) =>
      ({
        id,
        protocol: "ssh",
        passwordSet: true,
        savedCredentialId: linked.has(id) ? "saved" : "",
      }) as unknown as CatalogConnection,
  });
  controller.maybePromptOnConnected("a", "first");
  controller.maybePromptOnConnected("b", "second");
  controller.maybePromptOnConnected("c", "third");
  linked.add("b");
  assert.equal(controller.cancelPromptForConnection("a", "sibling"), false);
  assert.equal(controller.answerPrompt()!.connectionId, "a");
  assert.equal(controller.answerPrompt()!.connectionId, "c");
  assert.equal(controller.answerPrompt(), null);
});
