import assert from "node:assert/strict";
import test from "node:test";
import {
  deserializeScriptError,
  ScriptCapabilityError,
  ScriptCommandError,
  ScriptStoppedError,
  ScriptWaitTimeoutError,
  serializeScriptError,
} from "../src/services/scripting/scriptErrors.ts";

test("script error codes and RPC round-trip preserve stable codes and capabilities", () => {
  assert.equal(new ScriptStoppedError().code, "SCRIPT_STOPPED");
  assert.equal(new ScriptWaitTimeoutError("t").code, "SCRIPT_WAIT_TIMEOUT");
  assert.equal(new ScriptCommandError("f", "dir").code, "SCRIPT_COMMAND_ERROR");
  assert.equal(
    new ScriptCapabilityError("serialBaudDetection").code,
    "SCRIPT_CAPABILITY_UNAVAILABLE",
  );

  const restored = deserializeScriptError(
    serializeScriptError(new ScriptCapabilityError("serialBaudDetection", "unsupported")),
  );
  assert.equal(restored.code, "SCRIPT_CAPABILITY_UNAVAILABLE");
  assert.equal(restored.capability, "serialBaudDetection");
  assert.equal(restored.message, "unsupported");

  const timeout = deserializeScriptError(
    serializeScriptError(new ScriptWaitTimeoutError("timed out", { pattern: "#", timeout: 50 })),
  );
  assert.equal(timeout.name, "ScriptWaitTimeoutError");
  assert.equal(timeout.message, "timed out");
  assert.equal(timeout.code, "SCRIPT_WAIT_TIMEOUT");
});

test("script error serialization tolerates non-Error values", () => {
  assert.deepEqual(serializeScriptError("plain failure"), {
    name: "Error",
    message: "plain failure",
  });
  const restored = deserializeScriptError({ message: "rpc failure" });
  assert.equal(restored.name, "Error");
  assert.equal(restored.message, "rpc failure");
  assert.equal(restored.code, undefined);
});
