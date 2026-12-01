import assert from "node:assert/strict";
import test from "node:test";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.js";
import { createPasswordSavePromptController } from "../src/stores/passwordSavePromptController.js";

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
