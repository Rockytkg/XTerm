import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { createRenderer, nextTick, ref } from "vue";
import type { Ref } from "vue";
import { createI18n } from "vue-i18n";
import { useRemoteDesktopPane } from "../src/composables/useRemoteDesktopPane.ts";
import type {
  RemoteDesktopCredentialsPrompt,
  RemoteDesktopPaneOptions,
  ScaleMode,
} from "../src/composables/useRemoteDesktopPane.ts";
import { modalStack } from "../src/composables/modalStack.ts";

type Api = ReturnType<typeof useRemoteDesktopPane>;
type Overrides = {
  [K in "scale" | "clipboard" | "wheel" | "ctrlAltDel"]?: Partial<RemoteDesktopPaneOptions[K]>;
} & Partial<Pick<RemoteDesktopPaneOptions, "input" | "logger">> & {
    protocol?: "vnc" | "rdp";
    state?: Partial<RemoteDesktopPaneOptions["state"]>;
    setupExtra?: (api: Api) => void;
  };

const renderer = createRenderer({
  createComment: () => ({}),
  insert: () => {},
  remove: () => {},
} as any);

function mountRemotePane(t: TestContext, overrides: Overrides = {}) {
  const docEvents = new EventTarget();
  const fakeDoc = {
    body: {},
    activeElement: null as unknown,
    fullscreenElement: null,
    addEventListener: docEvents.addEventListener.bind(docEvents),
    removeEventListener: docEvents.removeEventListener.bind(docEvents),
  };
  const input = {
    ownerDocument: fakeDoc as unknown as Document,
    isConnected: true,
    focused: 0,
    getClientRects: () => [1],
    contains: (node: unknown) => node === input,
    focus: () => {
      input.focused += 1;
      fakeDoc.activeElement = input;
    },
  };
  const previousDoc = globalThis.document;
  globalThis.document = fakeDoc as unknown as Document;
  fakeDoc.activeElement = fakeDoc.body;
  const options: RemoteDesktopPaneOptions = {
    protocol: overrides.protocol || "vnc",
    state: {
      connectionState: ref({ status: "connected" }),
      foreground: ref(true),
      frontendSessionId: ref("session-1"),
      connectionInfo: ref({ host: "desktop.local", port: 5900 }),
      connected: ref(true),
      sessionError: ref(""),
      credentialsPrompt: ref<RemoteDesktopCredentialsPrompt | null>(null),
      ...overrides.state,
    },
    scale: {
      mode: ref<ScaleMode>("fit"),
      getCurrentMode: () => "fit",
      fullscreenTarget: ref({ requestFullscreen() {} }) as unknown as Ref<HTMLElement | null>,
      ...overrides.scale,
    },
    clipboard: {
      canSendLocal: () => false,
      sendLocalText: () => {},
      writeRemoteText: async () => {},
      ...overrides.clipboard,
    },
    input: { getElement: () => input as unknown as HTMLElement, ...overrides.input },
    wheel: { accumulator: { feed: () => {} }, ...overrides.wheel },
    ctrlAltDel: { send: () => {}, ...overrides.ctrlAltDel },
    logger: overrides.logger || { warn: () => {} },
    onRetryConnection: () => {},
  };
  let api: Api | undefined;
  const app = renderer.createApp({
    setup() {
      api = useRemoteDesktopPane(options);
      overrides.setupExtra?.(api);
      return () => null;
    },
  });
  app.use(createI18n({ legacy: false }));
  app.mount({});
  t.after(async () => {
    modalStack.remove("test-rdp-modal", false);
    await nextTick();
    app.unmount();
    await nextTick();
    if (previousDoc) globalThis.document = previousDoc;
    else delete (globalThis as Record<string, any>).document;
  });
  return { api: api as Api, options, input, fakeDoc };
}

test("工具栏动作后聚焦桌面，错误浮层与模态开关时释放远端键鼠并在浮层消失后恢复焦点", async (t) => {
  const sessionError = ref("");
  const released: string[] = [];
  const ctx = mountRemotePane(t, {
    state: { sessionError },
    input: { onRelease: () => void released.push("release") },
  });
  await nextTick();
  ctx.input.focused = 0;
  const toolbar = { focus() {} };
  ctx.fakeDoc.activeElement = toolbar;
  ctx.api.cycleScaleMode();
  assert.deepEqual([ctx.api.effectiveScaleMode.value, ctx.input.focused], ["none", 1]);
  ctx.fakeDoc.activeElement = toolbar;
  ctx.api.toggleFullscreen();
  assert.equal(ctx.input.focused, 2);
  sessionError.value = "boom";
  await nextTick();
  assert.deepEqual([released.length, ctx.input.focused], [1, 2]);
  sessionError.value = "";
  ctx.fakeDoc.activeElement = ctx.fakeDoc.body;
  await nextTick();
  assert.equal(ctx.input.focused, 3);
  modalStack.push("test-rdp-modal");
  await nextTick();
  assert.equal(released.length, 2);
});

test("远端剪贴板容错、Ctrl+Alt+Del 前台门控、垂直滚轮过滤与异常断开提示收敛在共享壳层", async (t) => {
  const warnings: unknown[][] = [];
  const sent: string[] = [];
  let cad = 0;
  const fed: number[] = [];
  const ctx = mountRemotePane(t, {
    clipboard: {
      writeRemoteText: async (text) => {
        if (text === "bad") throw new Error("denied");
        sent.push(text);
      },
    },
    logger: { warn: (...args: unknown[]) => void warnings.push(args) },
    ctrlAltDel: { send: () => cad++ },
    wheel: {
      isTrustedOnly: true,
      stopPropagation: true,
      accumulator: { feed: (e: WheelEvent) => void fed.push(e.deltaY) },
    },
  });
  await nextTick();
  await ctx.api.writeRemoteClipboard("hello");
  await ctx.api.writeRemoteClipboard("bad");
  await ctx.api.writeRemoteClipboard("");
  assert.deepEqual(sent, ["hello"]);
  assert.deepEqual(
    warnings.map((w) => w[0]),
    ["clipboard.write.failed"],
  );
  ctx.input.focused = 0;
  ctx.fakeDoc.activeElement = { focus() {} };
  ctx.api.sendCtrlAltDel();
  assert.deepEqual([cad, ctx.input.focused], [1, 1]);
  (ctx.options.state.foreground as Ref<boolean>).value = false;
  ctx.api.sendCtrlAltDel();
  assert.equal(cad, 1);
  (ctx.options.state.foreground as Ref<boolean>).value = true;
  for (const [props, expectedFlags] of [
    [{ isTrusted: false }, { prevented: false, stopped: false }],
    [
      { deltaY: 3, deltaX: 40 },
      { prevented: false, stopped: false },
    ],
    [{}, { prevented: true, stopped: true }],
  ] as const) {
    const flags = { prevented: false, stopped: false };
    const event = {
      isTrusted: true,
      deltaY: 120,
      deltaX: 0,
      preventDefault: () => (flags.prevented = true),
      stopPropagation: () => (flags.stopped = true),
      ...props,
    } as unknown as WheelEvent;
    ctx.api.handleDesktopWheel(event);
    assert.deepEqual(flags, expectedFlags);
  }
  assert.deepEqual(fed, [120]);
  ctx.api.markUnexpectedDisconnect(true, true);
  assert.equal(ctx.options.state.sessionError.value, "");
  ctx.api.markUnexpectedDisconnect(false, true);
  assert.equal(ctx.options.state.sessionError.value, "vncDesktop.disconnectedUnexpectedly");
  ctx.options.state.sessionError.value = "";
  (ctx.options.state.connectionState as Ref<{ status: string }>).value = { status: "closed" };
  ctx.api.markUnexpectedDisconnect(false, true);
  assert.equal(ctx.options.state.sessionError.value, "");
});

test("远端关闭让桥延迟收尾且重连取消旧收尾，failed 状态在已连接时延迟销毁", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const connectionState = ref({ status: "connected" });
  const url = ref("first");
  const connected = ref(false);
  const calls: string[] = [];
  mountRemotePane(t, {
    protocol: "rdp",
    state: { connectionState, connected },
    setupExtra: ({ watchBridge }) => {
      watchBridge(
        () => url.value,
        () => {
          connected.value = true;
          calls.push(url.value);
        },
        () => {
          connected.value = false;
          calls.push("destroy");
        },
      );
    },
  });
  connectionState.value = { status: "closed" };
  url.value = "";
  await nextTick();
  assert.deepEqual(calls, ["first"]);
  connectionState.value = { status: "connected" };
  url.value = "second";
  await nextTick();
  t.mock.timers.tick(1000);
  assert.deepEqual(calls, ["first", "destroy", "second"]);
  connectionState.value = { status: "failed" };
  await nextTick();
  assert.equal(connected.value, true);
  t.mock.timers.tick(1000);
  assert.equal(connected.value, false);
});
