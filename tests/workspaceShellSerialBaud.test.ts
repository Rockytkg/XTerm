import assert from "node:assert/strict";
import test from "node:test";
import { createPinia } from "pinia";
import { ref } from "vue";
import { mountHeadless } from "./helpers/headlessMount.ts";

globalThis.window = {
  setTimeout: ((callback: () => void, ms?: number) =>
    setTimeout(callback, ms)) as unknown as typeof window.setTimeout,
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
} as unknown as Window & typeof globalThis;

const { i18n } = await import("../src/i18n/index.ts");
const { useToasts } = await import("../src/composables/useToasts.ts");
const { useWorkspaceShellController } =
  await import("../src/composables/useWorkspaceShellController.ts");

function mountShell(reconnectSerialAutoBaud: (connectionId: string) => Promise<any>) {
  const { result: shell, unmount } = mountHeadless(
    () =>
      useWorkspaceShellController({
        activeConnection: ref("front-1"),
        activeConnectionInfo: ref({
          id: "front-1",
          connectionId: "conn-1",
          baudRate: "auto",
          capabilities: { serialBaudDetection: true },
        }),
        activeTab: ref("shell"),
        preferences: ref({}),
        sessionRecordings: ref(new Map()),
        sessionTabs: ref([]),
        connectTo: () => {},
        reconnectSerialAutoBaud,
        refreshConnectionList: async () => {},
        selectTab: () => {},
        toggleSessionRecording: async () => false,
        navigate: () => {},
      }),
    (app) => {
      app.use(createPinia());
      app.use(i18n);
    },
  );
  return { shell, unmount };
}

function lastOpenToast() {
  const list = useToasts().toasts.value.filter((item) => item.open);
  return list[list.length - 1] || null;
}

test("重检测抛错、未确认或不可发起后 pendingSerialRedetect 均清空，可立即重试", async () => {
  const outcomes = [
    () => Promise.reject('{"code":"INTERNAL_ERROR","detail":"serial port busy"}'),
    () => Promise.resolve({ confirmed: false, baudRate: 57600 }),
    () => Promise.resolve(false),
    () => Promise.resolve({ confirmed: true, baudRate: 115200 }),
  ];
  const expected: Array<[string, string, string?]> = [
    ["error", "notifications.serialBaudFailed", "serial port busy"],
    ["warning", "notifications.serialBaudUnconfirmed"],
    ["error", "notifications.serialBaudUnavailable"],
    ["success", "notifications.serialBaudSucceeded"],
  ];
  const calls: string[] = [];
  const { shell, unmount } = mountShell((connectionId) => {
    calls.push(connectionId);
    return outcomes[calls.length - 1]();
  });
  try {
    for (let round = 0; round < outcomes.length; round += 1) {
      await shell.handleWorkspaceTabbarAction("quick-redetect-baud");
      const toast = lastOpenToast();
      assert.equal(calls.length, round + 1, "不应被 pending 锁吞掉下一次重试");
      assert.ok(toast);
      assert.equal(toast.type, expected[round][0]);
      assert.equal(toast.title, i18n.global.t(expected[round][1]));
      if (expected[round][2]) assert.equal(toast.message, expected[round][2]);
      useToasts().dismissToast(toast.id);
    }
  } finally {
    unmount();
  }
});

test("在途重检测期间拦截并发重入，完成后放行下一次", async () => {
  const gate = Promise.withResolvers<unknown>();
  let calls = 0;
  const { shell, unmount } = mountShell(() => {
    calls += 1;
    return calls === 1 ? gate.promise : Promise.resolve({ confirmed: true, baudRate: 9600 });
  });
  try {
    const first = shell.handleWorkspaceTabbarAction("quick-redetect-baud");
    const second = shell.handleWorkspaceTabbarAction("quick-redetect-baud");
    assert.equal(calls, 1);
    gate.resolve({ confirmed: true, baudRate: 9600 });
    await Promise.all([first, second]);
    assert.equal(lastOpenToast()?.type, "success");

    useToasts().dismissToast(lastOpenToast()?.id);
    await shell.handleWorkspaceTabbarAction("quick-redetect-baud");
    assert.equal(calls, 2);
    assert.equal(lastOpenToast()?.type, "success");
  } finally {
    unmount();
  }
});
