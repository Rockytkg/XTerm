import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./helpers/mockIpcCoreLoader.ts", import.meta.url);

const { ipcCoreState, resetIpcCoreState, resolveNext, rejectNext } =
  await import("./helpers/mockIpcCore.ts");
const { preferences } = await import("../src/composables/useAppPreferences.ts");

let checkerInstanceSeq = 0;
function freshChecker() {
  checkerInstanceSeq += 1;
  return import(`../src/composables/useUpdateChecker.ts?instance=${checkerInstanceSeq}`);
}

function callsOf(command: string) {
  return ipcCoreState.calls.filter((call) => call.command === command);
}

function updateStatus(overrides = {}) {
  return {
    latestVersion: "1.0.0",
    updateAvailable: false,
    releaseUrl: null,
    releaseName: null,
    releaseNotes: null,
    publishedAt: null,
    assetUrl: null,
    ...overrides,
  };
}

test.beforeEach(() => {
  resetIpcCoreState();
  preferences.updateChannel = "stable";
  preferences.updateNotificationsEnabled = true;
  preferences.updateSkippedVersion = "";
});

test("silent check dedupes requests, caches per channel and ignores stale responses", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const checker = await freshChecker();
  const checkCalls = () => callsOf("check_for_updates");

  const first = checker.runSilentUpdateCheck();
  const second = checker.runSilentUpdateCheck();
  assert.strictEqual(first, second);
  resolveNext("check_for_updates", updateStatus({ latestVersion: "1.0.1" }));
  await first;

  assert.equal((await checker.runSilentUpdateCheck())?.latestVersion, "1.0.1");
  assert.equal(checkCalls().length, 1);

  preferences.updateChannel = "dev";
  const devCheck = checker.runSilentUpdateCheck();
  assert.deepEqual(checkCalls().at(-1)?.payload, { channel: "dev" });
  resolveNext("check_for_updates", updateStatus({ latestVersion: "1.1.0-dev" }));
  await devCheck;

  t.mock.timers.tick(5 * 60 * 1000 + 1);
  const failing = checker.runSilentUpdateCheck();
  rejectNext("check_for_updates", new Error("rate limited"));
  await assert.rejects(failing, /rate limited/);

  const retry = checker.runSilentUpdateCheck();
  assert.equal(checkCalls().length, 4);
  resolveNext("check_for_updates", updateStatus());
  await retry;
});

test("channel switch in flight keeps cached status from stale channel", async () => {
  const checker = await freshChecker();
  const stableCheck = checker.runSilentUpdateCheck();
  preferences.updateChannel = "dev";
  const devCheck = checker.runSilentUpdateCheck();

  resolveNext("check_for_updates", updateStatus({ latestVersion: "stable-latest" }));
  resolveNext("check_for_updates", updateStatus({ latestVersion: "dev-latest" }));
  assert.equal((await stableCheck)?.latestVersion, "stable-latest");
  assert.equal((await devCheck)?.latestVersion, "dev-latest");
  assert.equal(checker.updateState.status?.latestVersion, "dev-latest");
});

test("notification policy distinguishes auto, skipped version and manual checks", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const checker = await freshChecker();
  const { updateState } = checker;
  preferences.updateSkippedVersion = "1.1.0";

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
  assert.equal(updateState.dialogOpen, false, "跳过的版本不自动弹窗");
  assert.equal(callsOf("check_for_updates").length, 1, "近期结果直接复用");

  preferences.updateSkippedVersion = "";
  const manual = checker.runManualUpdateCheck();
  assert.equal(callsOf("check_for_updates").length, 2);
  resolveNext("check_for_updates", updateStatus({ latestVersion: "1.1.0", updateAvailable: true }));
  await manual;
  assert.equal(updateState.dialogOpen, true);
});

test("downloadUpdate uses native open, falls back to direct URL or release page", async () => {
  const checker = await freshChecker();
  const assetUrl = "https://github.com/Rockytkg/xterm/releases/download/v1.1.0/a-x64-setup.exe";
  const releaseUrl = "https://github.com/Rockytkg/xterm/releases/tag/v1.1.0";
  const openedUrls = () =>
    callsOf("plugin:opener|open_url").map((call) => (call.payload as { url: string }).url);
  const finish = async (task: Promise<unknown>) => {
    await new Promise((resolve) => setImmediate(resolve));
    for (const entry of [...ipcCoreState.pending]) resolveNext(entry.command, undefined);
    await task;
  };

  checker.updateState.status = updateStatus({ releaseUrl, assetUrl });
  const nativeDownload = checker.downloadUpdate();
  assert.deepEqual(callsOf("open_update_download")[0]?.payload, { url: assetUrl });
  resolveNext("open_update_download", undefined);
  await nativeDownload;
  assert.deepEqual(openedUrls(), []);

  const failedNative = checker.downloadUpdate();
  rejectNext("open_update_download", new Error("no opener"));
  await finish(failedNative);
  assert.deepEqual(openedUrls(), [assetUrl]);

  checker.updateState.status = updateStatus({ releaseUrl, assetUrl: null });
  await finish(checker.downloadUpdate());
  assert.deepEqual(openedUrls(), [assetUrl, releaseUrl]);
  assert.equal(callsOf("open_update_download").length, 2);
});
