import test from "node:test";
import assert from "node:assert/strict";
import { validateJumpHosts } from "../src/components/connection-dialog/jumpHosts.ts";
import type { JumpHostInput } from "../src/components/connection-dialog/jumpHosts.ts";
import { isCredentialPromptError } from "../src/stores/sshCredentialPromptController.ts";

test("jump failures never offer to replace target credentials", () => {
  for (const code of ["jump_auth_rejected", "jump_key_invalid", "jump_auth_failed"]) {
    assert.equal(isCredentialPromptError({ code }, "ssh"), false);
  }
  assert.equal(isCredentialPromptError({ code: "ssh_auth_rejected" }, "ssh"), true);
});

test("allow empty passwords and locate broken hops before saving", () => {
  const first = { host: "gateway", user: "tester", password: "" };
  const validate = (second: JumpHostInput) => validateJumpHosts([first, second], [], "target", []);
  assert.equal(validate({ ...first, port: "22" }), null);
  assert.deepEqual(validate({ ...first, port: "65536" }), { index: 1, key: "portInvalid" });
  assert.equal(validate({ connectionId: "target" })!.key, "jumpHostSelfReference");
  assert.equal(
    validate({ ...first, savedCredentialId: "missing" })!.key,
    "jumpHostCredentialRequired",
  );
});

test("manual keys require key material but allow an unencrypted key", () => {
  const hop = { host: "gateway", user: "root", authMethod: "key", keyPassphrase: "phrase" };
  assert.equal(validateJumpHosts([hop], [], "", [])!.key, "keyRequired");
  assert.equal(
    validateJumpHosts([{ ...hop, privateKey: "key", keyPassphrase: "" }], [], "", []),
    null,
  );
});
