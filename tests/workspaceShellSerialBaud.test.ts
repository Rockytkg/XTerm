import assert from "node:assert/strict";
import test from "node:test";
import { createPinia } from "pinia";
import { createRenderer, ref } from "vue";

import { register } from "node:module";

register(
  `data:text/javascript,${encodeURIComponent(`
    export async function resolve(specifier, context, nextResolve) {
      try {
        return await nextResolve(specifier, context);
      } catch (error) {
        if (
          error?.code === "ERR_MODULE_NOT_FOUND" &&
          (specifier.startsWith("./") || specifier.startsWith("../"))
        ) {
          return nextResolve(specifier + ".ts", context);
        }
        if (error?.code === "ERR_UNSUPPORTED_DIR_IMPORT") {
          return nextResolve(specifier + "/index.js", context);
        }
        throw error;
      }
    }
  `)}`,
  import.meta.url,
);

globalThis.window = {
  setTimeout: ((callback: () => void, ms?: number) =>
    setTimeout(callback, ms)) as unknown as typeof window.setTimeout,
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
} as unknown as Window & typeof globalThis;

const { i18n } = await import("../src/i18n/index.ts");
const { useToasts } = await import("../src/composables/useToasts.ts");
const { useWorkspaceShellController } =
  await import("../src/composables/useWorkspaceShellController.ts");

const renderer = createRenderer({
  patchProp() {},
  insert() {},
  remove() {},
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  setText() {},
  setElementText() {},
  parentNode: () => null,
  nextSibling: () => null,
  querySelector: () => null,
  setScopeId() {},
  cloneNode: (node) => ({ ...node }),
  insertStaticContent: () => [{}, {}],
});

function deferred() {
  let resolve!: (value?: any) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<any>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function t(key: string, params?: Record<string, unknown>) {
  return i18n.global.t(key, params || {});
}

async function mountShell(reconnectSerialAutoBaud: (connectionId: string) => Promise<any>) {
  const activeConnection = ref("front-1");
  const activeConnectionInfo = ref({
    id: "front-1",
    connectionId: "conn-1",
    baudRate: "auto",
    capabilities: { serialBaudDetection: true },
  });
  const activeTab = ref("shell");
  let shell!: ReturnType<typeof useWorkspaceShellController>;
  const app = renderer.createApp({
    setup() {
      shell = useWorkspaceShellController({
        activeConnection,
        activeConnectionInfo,
        activeTab,
        preferences: ref({}),
        sessionRecordings: ref(new Map()),
        sessionTabs: ref([]),
        connectTo: () => {},
        reconnectSerialAutoBaud,
        refreshConnectionList: async () => {},
        selectTab: () => {},
        toggleSessionRecording: async () => false,
        navigate: () => {},
      });
      return () => null;
    },
  });
  app.use(createPinia());
  app.use(i18n);
  app.mount({});
  return { shell, unmount: () => app.unmount() };
}

function openToasts() {
  return useToasts().toasts.value.filter((item) => item.open);
}

function lastOpenToast() {
  const list = openToasts();
  return list[list.length - 1] || null;
}

test("重检测抛错、未确认或不可发起后 pendingSerialRedetect 均清空，可立即重试", async () => {
  const outcomes = [
    () => Promise.reject('{"code":"INTERNAL_ERROR","detail":"serial port busy"}'),
    () => Promise.resolve({ confirmed: false, baudRate: 57600 }),
    () => Promise.resolve(false),
    () => Promise.resolve({ confirmed: true, baudRate: 115200 }),
  ];
  const calls: string[] = [];
  const { shell, unmount } = await mountShell((connectionId) => {
    calls.push(connectionId);
    return outcomes[calls.length - 1]();
  });
  try {
    for (let round = 0; round < 4; round += 1) {
      await shell.handleWorkspaceTabbarAction("quick-redetect-baud");
      const toast = lastOpenToast();
      assert.equal(
        calls.length,
        round + 1,
        `round ${round} should not be swallowed by pending lock`,
      );
      assert.ok(toast);
      assert.equal(toast.open, true);
      if (round === 0) {
        assert.equal(toast.type, "error");
        assert.equal(toast.title, t("notifications.serialBaudFailed"));
        assert.equal(toast.message, "serial port busy");
      } else if (round === 1) {
        assert.equal(toast.type, "warning");
        assert.equal(toast.title, t("notifications.serialBaudUnconfirmed"));
      } else if (round === 2) {
        assert.equal(toast.type, "error");
        assert.equal(toast.title, t("notifications.serialBaudUnavailable"));
      } else {
        assert.equal(toast.type, "success");
        assert.equal(toast.title, t("notifications.serialBaudSucceeded"));
      }
      useToasts().dismissToast(toast.id);
    }
  } finally {
    unmount();
  }
});

test("在途重检测期间拦截并发重入，完成后放行下一次", async () => {
  const gate = deferred();
  let calls = 0;
  const { shell, unmount } = await mountShell(() => {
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
