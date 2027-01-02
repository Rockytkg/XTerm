import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./helpers/mockIpcCoreLoader.ts", import.meta.url);

const { ipcCoreState, resetIpcCoreState, resolveNext, rejectNext } =
  await import("./helpers/mockIpcCore.ts");
const { preferences } = await import("../src/composables/useAppPreferences.ts");

// 每个用例一份独立的 checker 模块实例：模块级缓存（新鲜度、in-flight）互不影响；
// preferences 来自共享的 useAppPreferences，在用例间手动复位。
let checkerInstanceSeq = 0;
function freshChecker() {
  checkerInstanceSeq += 1;
  return import(`../src/composables/useUpdateChecker.ts?instance=${checkerInstanceSeq}`);
}

function checkCalls() {
  return ipcCoreState.calls.filter((call) => call.command === "check_for_updates");
}

function updateStatus(overrides = {}) {
  return {
    currentVersion: "1.0.0",
    latestVersion: "1.0.0",
    updateAvailable: false,
    releaseUrl: null,
    releaseName: null,
    ...overrides,
  };
}

test.beforeEach(() => {
  resetIpcCoreState();
  preferences.updateChannel = "stable";
  preferences.updateNotificationsEnabled = true;
  preferences.updateSkippedVersion = "";
});

test("concurrent silent checks share one request", async () => {
  const checker = await freshChecker();
  const first = checker.runSilentUpdateCheck();
  const second = checker.runSilentUpdateCheck();
  assert.strictEqual(first, second);
  assert.deepEqual(
    checkCalls().map((call) => call.payload),
    [{ channel: "stable" }],
  );
  resolveNext("check_for_updates", updateStatus());
  assert.deepEqual(await Promise.all([first, second]), [updateStatus(), updateStatus()]);
});

test("a fresh silent result is reused without a new request", async () => {
  const checker = await freshChecker();
  const first = checker.runSilentUpdateCheck();
  resolveNext("check_for_updates", updateStatus());
  await first;

  const status = await checker.runSilentUpdateCheck();
  assert.equal(checkCalls().length, 1);
  assert.equal(status.updateAvailable, false);
});

test("a stale result triggers a new silent request", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const checker = await freshChecker();
  const first = checker.runSilentUpdateCheck();
  resolveNext("check_for_updates", updateStatus());
  await first;

  t.mock.timers.tick(5 * 60 * 1000 + 1);

  const second = checker.runSilentUpdateCheck();
  assert.equal(checkCalls().length, 2);
  resolveNext("check_for_updates", updateStatus({ latestVersion: "1.0.1", updateAvailable: true }));
  assert.equal((await second).latestVersion, "1.0.1");
});

test("manual check always requests and opens the dialog on update", async () => {
  const checker = await freshChecker();
  const { dialogOpen } = checker.useUpdateChecker();
  const silent = checker.runSilentUpdateCheck();
  resolveNext("check_for_updates", updateStatus());
  await silent;
  assert.equal(dialogOpen.value, false);

  const manual = checker.runManualUpdateCheck();
  assert.equal(checkCalls().length, 2);
  resolveNext("check_for_updates", updateStatus({ latestVersion: "1.1.0", updateAvailable: true }));
  const status = await manual;
  assert.equal(status.updateAvailable, true);
  assert.equal(dialogOpen.value, true);
});

test("switching channel bypasses the cached result", async () => {
  const checker = await freshChecker();
  const stableCheck = checker.runSilentUpdateCheck();
  resolveNext("check_for_updates", updateStatus());
  await stableCheck;

  preferences.updateChannel = "dev";
  const devCheck = checker.runSilentUpdateCheck();
  assert.deepEqual(
    checkCalls().map((call) => (call.payload as { channel: string }).channel),
    ["stable", "dev"],
  );
  resolveNext("check_for_updates", updateStatus());
  await devCheck;
});

test("checks for different channels in flight do not share a request", async () => {
  const checker = await freshChecker();
  const stableCheck = checker.runSilentUpdateCheck();
  preferences.updateChannel = "dev";
  const devCheck = checker.runSilentUpdateCheck();
  assert.notStrictEqual(stableCheck, devCheck);
  assert.deepEqual(
    checkCalls().map((call) => (call.payload as { channel: string }).channel),
    ["stable", "dev"],
  );
  resolveNext("check_for_updates", updateStatus({ latestVersion: "stable-latest" }));
  resolveNext("check_for_updates", updateStatus({ latestVersion: "dev-latest" }));
  assert.equal((await stableCheck).latestVersion, "stable-latest");
  assert.equal((await devCheck).latestVersion, "dev-latest");
});

test("a failed check is not cached and a later silent check retries", async () => {
  const checker = await freshChecker();
  const failing = checker.runSilentUpdateCheck();
  rejectNext("check_for_updates", new Error("rate limited"));
  await assert.rejects(failing, /rate limited/);

  const retry = checker.runSilentUpdateCheck();
  assert.equal(checkCalls().length, 2);
  resolveNext("check_for_updates", updateStatus());
  await retry;
});

test("the startup auto check reuses a fresh silent result but still notifies", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const checker = await freshChecker();
  const { dialogOpen } = checker.useUpdateChecker();
  const silent = checker.runSilentUpdateCheck();
  resolveNext(
    "check_for_updates",
    updateStatus({
      latestVersion: "1.1.0",
      updateAvailable: true,
      releaseUrl: "https://example.com/release",
    }),
  );
  await silent;

  checker.scheduleAutoUpdateCheck(4000);
  t.mock.timers.tick(4000);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(checkCalls().length, 1);
  assert.equal(dialogOpen.value, true);
});
