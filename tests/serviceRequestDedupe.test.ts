import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./helpers/mockServiceRunnerLoader.ts", import.meta.url);

const { serviceRunnerState, resetServiceRunnerState, resolveNext, rejectNext } =
  await import("./helpers/mockServiceRunner.ts");
const { loadCredentialContext, loadCredentialRelations } =
  await import("../src/services/credentialContext.ts");

test.beforeEach(resetServiceRunnerState);

test("credential context shares one IPC batch, normalizes null lists and recovers after rejection", async () => {
  const first = loadCredentialContext();
  const second = loadCredentialContext();
  assert.strictEqual(first, second);
  assert.deepEqual(serviceRunnerState.calls, [
    "credentials_list",
    "credentials_usages",
    "workspace_bootstrap",
  ]);

  rejectNext("credentials_list", new Error("temporary failure"));
  await assert.rejects(first, /temporary failure/);

  const retry = loadCredentialContext();
  assert.strictEqual(retry === first, false);
  resolveNext("credentials_list", null);
  resolveNext("credentials_usages", [{ credentialId: "credential-1" }]);
  resolveNext("workspace_bootstrap", { connections: null });
  assert.deepEqual(await retry, {
    credentials: [],
    usages: [{ credentialId: "credential-1" }],
    connections: [],
  });
});

test("credential relations only load usages and bootstrap, sharing concurrent requests", async () => {
  const first = loadCredentialRelations();
  assert.strictEqual(loadCredentialRelations(), first);
  assert.deepEqual(serviceRunnerState.calls, ["credentials_usages", "workspace_bootstrap"]);
  resolveNext("credentials_usages", []);
  resolveNext("workspace_bootstrap", { connections: [{ id: "connection-1" }] });
  assert.deepEqual(await first, { usages: [], connections: [{ id: "connection-1" }] });
  assert.equal(serviceRunnerState.calls.includes("credentials_list"), false);
});
