import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./helpers/mockIpcCoreLoader.mjs", import.meta.url);

const { ipcCoreState, resetIpcCoreState, resolveNext, rejectNext } = await import(
  "./helpers/mockIpcCore.mjs"
);

// 元数据缓存是模块级状态：每个用例一份独立的服务模块实例，互不影响。
let serviceInstanceSeq = 0;
function freshAppInfoService() {
  serviceInstanceSeq += 1;
  return import(`../src/services/appInfo.js?instance=${serviceInstanceSeq}`);
}

function metadataCalls() {
  return ipcCoreState.calls.filter((call) => call.command === "app_metadata");
}

test.beforeEach(() => {
  resetIpcCoreState();
});

test("concurrent metadata reads share one request and stay cached after success", async () => {
  const service = await freshAppInfoService();
  const metadata = { name: "XTerm", version: "1.0.7" };
  const first = service.getAppMetadata();
  const second = service.getAppMetadata();
  assert.strictEqual(first, second);
  assert.equal(metadataCalls().length, 1);
  resolveNext("app_metadata", metadata);
  assert.deepEqual(await first, metadata);

  assert.strictEqual(service.getAppMetadata(), first);
  assert.equal(metadataCalls().length, 1);
});

test("a failed metadata read clears the cache so a later read retries", async () => {
  const service = await freshAppInfoService();
  const failing = service.getAppMetadata();
  rejectNext("app_metadata", new Error("ipc down"));
  await assert.rejects(failing, /ipc down/);

  const retry = service.getAppMetadata();
  assert.notStrictEqual(retry, failing);
  assert.equal(metadataCalls().length, 2);
  resolveNext("app_metadata", { name: "XTerm", version: "1.0.7" });
  assert.deepEqual(await retry, { name: "XTerm", version: "1.0.7" });
});

test("checkForUpdates forwards the channel to the backend", async () => {
  const service = await freshAppInfoService();
  const request = service.checkForUpdates("dev");
  assert.deepEqual(ipcCoreState.calls.at(-1), {
    command: "check_for_updates",
    payload: { channel: "dev" },
  });
  resolveNext("check_for_updates", { updateAvailable: false });
  await request;
});
