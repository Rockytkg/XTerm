import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.js";
import { createPasswordSavePromptController } from "../src/stores/passwordSavePromptController.js";

register("./helpers/mockServiceRunnerLoader.mjs", import.meta.url);

const { resetServiceRunnerState, resolveNext, serviceRunnerState } =
  await import("./helpers/mockServiceRunner.mjs");
const { createSshConnectionFlow } = await import("../src/stores/sshConnectionFlow.js");

test.beforeEach(() => {
  resetServiceRunnerState();
});

function connectionRecord(overrides = {}) {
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
  };
}

function controllerFor(connection) {
  return createPasswordSavePromptController({
    getConnection: (id) => (id === "conn-1" ? connection : null),
  });
}

test("prompts once for a persisted connection with an unsaved password", () => {
  const controller = controllerFor(connectionRecord());
  assert.equal(controller.maybePromptOnConnected("conn-1"), true);
  const prompt = controller.passwordSavePrompt.value;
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

test("never prompts for serial/telnet or ssh key-auth connections", () => {
  // 串口/Telnet 的 open 成功与密码无关（无认证/带内登录），永不询问；
  // SSH 密钥认证的有效材料是密钥，询问会把 authMethod 翻转成空密码认证。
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
  assert.equal(profile.password, "");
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
    form,
  });
  assert.equal(profile.details.jumpHosts.length, 1);
  assert.equal(profile.details.jumpHosts[0].password, "hop-secret");
  assert.equal(profile.details.jumpHosts[0].savedCredentialId, undefined);
});

// ── 首连"保存到凭证管理"询问：打开与 host-key 认证两条成功路径的统一入口 ──

function flowFor(connection, { attemptCurrent = true } = {}) {
  const controller = createPasswordSavePromptController({
    getConnection: (id) => (id === connection.id ? connection : null),
  });
  const flow = createSshConnectionFlow({
    connectionRuntime: { isCurrent: () => attemptCurrent },
    dispatchConnectionEvent: () => {},
    getConnection: (id) => (id === connection.id ? connection : null),
    getSessionInstance: () => null,
    hostKeyPromptController: { cancelPromptForConnection: () => {} },
    passwordSavePromptController: controller,
    refreshConnectionList: async () => {},
    reconnectSession: () => {},
  });
  return { controller, flow };
}

async function nextPending(command) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const entry = serviceRunnerState.pending.find((item) => item.command === command);
    if (entry) return entry;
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
  assert.equal(controller.passwordSavePrompt.value?.connectionId, "conn-1");
  assert.equal(controller.passwordSavePrompt.value?.name, "lab");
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
  assert.equal(flow.handleVncRfbAuthenticated("conn-1"), true);
  assert.equal(controller.passwordSavePrompt.value?.connectionId, "conn-1");
});

test("terminated VNC connects prompt right away without the RFB report", () => {
  const connection = connectionRecord({ protocol: "vnc" });
  const { controller, flow } = flowFor(connection);
  flow.handleOpenResponse(
    "conn-1",
    { status: "connected", sessionId: "backend-1", vncBridge: { authPassthrough: false } },
    { attemptToken: 1, sessionId: "front-1" },
  );
  assert.equal(controller.passwordSavePrompt.value?.connectionId, "conn-1");
});

test("saving uses the credential name typed in the dialog", async () => {
  const { controller, flow } = flowFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");

  const answering = flow.saveConnectionPassword("  机房交换机  ");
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

  const answering = flow.saveConnectionPassword("   ");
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
  const answering = flow.saveConnectionPassword("空口令主机");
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
  const answering = flow.saveConnectionPassword("x");
  resolveNext("connection_get", storedProfile({ password: null }));
  assert.equal(await answering, false);
  assert.equal(serviceRunnerState.calls.includes("credentials_create"), false);
});

test("keeping the password local without opt-out asks again on the next connect", async () => {
  const { controller, flow } = flowFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");

  // 未勾选"不再询问"：只关闭本次弹窗，不发任何后端请求。
  assert.equal(flow.keepConnectionPasswordLocal(false), true);
  assert.equal(controller.passwordSavePrompt.value, null);
  assert.deepEqual(serviceRunnerState.calls, []);

  // 下次连接成功仍默认弹出。
  assert.equal(controller.maybePromptOnConnected("conn-1"), true);
});

test("opting out persists the dismissed flag on the connection", async () => {
  const { controller, flow } = flowFor(connectionRecord());
  controller.maybePromptOnConnected("conn-1");

  const answering = flow.keepConnectionPasswordLocal(true);
  resolveNext("connection_get", storedProfile());
  const update = await nextPending("connection_update");
  assert.equal(update.payload.profile.options.passwordPromptDismissed, true);
  resolveNext("connection_update", null);

  assert.equal(await answering, true);
  assert.equal(controller.passwordSavePrompt.value, null);
  assert.equal(serviceRunnerState.calls.includes("credentials_create"), false);
});
