import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./helpers/mockServiceRunnerLoader.ts", import.meta.url);

const { resetServiceRunnerState, serviceRunnerState, findPendingCommand } =
  await import("./helpers/mockServiceRunner.ts");
const { createWorkspaceProxyModule } = await import("../src/stores/workspaceProxyModule.ts");

function proxySetup() {
  resetServiceRunnerState();
  const module = createWorkspaceProxyModule();
  module.proxyConfig.value = { bindIp: "0.0.0.0", port: 3128, running: false };
  module.proxyStats.value = {
    uploadBytesTotal: 10,
    downloadBytesTotal: 20,
    uploadBytesPerSec: 1,
    downloadBytesPerSec: 2,
  };
  return { module, proxyConfig: module.proxyConfig, proxyStats: module.proxyStats };
}

async function settleCommand(command: string, value: unknown, reject = false) {
  const entry = await findPendingCommand(command);
  serviceRunnerState.pending.splice(serviceRunnerState.pending.indexOf(entry), 1);
  if (reject) entry.reject(value);
  else entry.resolve(value);
}

test("proxy mutations serialize, apply config only, and never mirror into stats", async () => {
  const { module, proxyConfig, proxyStats } = proxySetup();
  const first = module.updateProxyServerPort(3129);
  const second = module.startProxyServer(3129, "127.0.0.1");
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(serviceRunnerState.calls.filter((c) => c === "update_port").length, 1);
  await settleCommand("update_port", { bindIp: "0.0.0.0", port: 3129, running: false });
  await settleCommand("start_proxy", { bindIp: "127.0.0.1", port: 3129, running: true });
  await Promise.all([first, second]);

  assert.deepEqual(proxyConfig.value, { bindIp: "127.0.0.1", port: 3129, running: true });
  assert.deepEqual(proxyStats.value, {
    uploadBytesTotal: 10,
    downloadBytesTotal: 20,
    uploadBytesPerSec: 1,
    downloadBytesPerSec: 2,
  });
});

test("failed mutation reconciles snapshot and rethrows original error without blocking next mutation", async () => {
  const { module, proxyConfig } = proxySetup();
  const failure = new Error("port in use");
  const failing = module.updateProxyServerPort(80);
  const next = module.updateProxyServerPort(3129);

  await settleCommand("update_port", failure, true);
  await settleCommand("get_proxy_config", { bindIp: "0.0.0.0", port: 3128, running: true });
  await settleCommand("get_proxy_stats", { uploadBytesTotal: 0, downloadBytesTotal: 0 });
  await assert.rejects(failing, (error) => error === failure);
  assert.equal(proxyConfig.value.port, 3128);

  await settleCommand("update_port", { bindIp: "0.0.0.0", port: 3129, running: false });
  await next;
  assert.equal(proxyConfig.value.port, 3129);
});

test("hydrate result arriving after a newer mutation is ignored as stale", async () => {
  const { module, proxyConfig } = proxySetup();
  const hydrating = module.hydrateProxy();
  const mutation = module.updateProxyServerPort(4000);

  await settleCommand("get_proxy_config", { bindIp: "0.0.0.0", port: 9999, running: false });
  await settleCommand("get_proxy_stats", {});
  await hydrating;
  assert.equal(proxyConfig.value.port, 3128);

  await settleCommand("update_port", { bindIp: "0.0.0.0", port: 4000, running: false });
  await mutation;
  assert.equal(proxyConfig.value.port, 4000);
});
