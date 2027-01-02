import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createRenderer, nextTick, reactive, ref } from "vue";
import type { Ref } from "vue";
import { createI18n } from "vue-i18n";
import { useRemoteDesktopPane } from "../src/composables/useRemoteDesktopPane.ts";
import type {
  RemoteDesktopCredentialsPrompt,
  RemoteDesktopPaneOptions,
  ScaleMode,
} from "../src/composables/useRemoteDesktopPane.ts";
import { modalStack } from "../src/composables/modalStack.ts";

type RemoteDesktopPaneApi = ReturnType<typeof useRemoteDesktopPane>;

type OptionsOverrides = {
  state?: Partial<RemoteDesktopPaneOptions["state"]>;
  scale?: Partial<RemoteDesktopPaneOptions["scale"]>;
  clipboard?: Partial<RemoteDesktopPaneOptions["clipboard"]>;
  input?: RemoteDesktopPaneOptions["input"];
  wheel?: Partial<RemoteDesktopPaneOptions["wheel"]>;
  ctrlAltDel?: Partial<RemoteDesktopPaneOptions["ctrlAltDel"]>;
  logger?: RemoteDesktopPaneOptions["logger"];
  onRetryConnection?: RemoteDesktopPaneOptions["onRetryConnection"];
  onCredentialsSubmit?: RemoteDesktopPaneOptions["onCredentialsSubmit"];
};

function createOptions(overrides: OptionsOverrides = {}): RemoteDesktopPaneOptions {
  return {
    protocol: "vnc",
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
    input: overrides.input,
    wheel: {
      accumulator: { feed: () => {} },
      ...overrides.wheel,
    },
    ctrlAltDel: {
      send: () => {},
      ...overrides.ctrlAltDel,
    },
    logger: overrides.logger || { warn: () => {} },
    onRetryConnection: overrides.onRetryConnection || (() => {}),
    onCredentialsSubmit: overrides.onCredentialsSubmit,
  };
}

function mountRemotePane(overrides: OptionsOverrides = {}) {
  let api: RemoteDesktopPaneApi | undefined;
  const input = {
    ownerDocument: null as Document | null,
    isConnected: true,
    focused: 0,
    getClientRects: () => [1],
    closest: () => null,
    matches: () => false,
    contains: (node: unknown) => node === input,
    focus: () => {
      input.focused = (input.focused || 0) + 1;
      (globalThis.document as unknown as { activeElement: unknown }).activeElement = input;
    },
  };
  const previousDoc = globalThis.document;
  const docEvents = new EventTarget();
  globalThis.document = {
    body: {},
    activeElement: null,
    fullscreenElement: null,
    addEventListener: docEvents.addEventListener.bind(docEvents),
    removeEventListener: docEvents.removeEventListener.bind(docEvents),
  } as unknown as Document;
  input.ownerDocument = globalThis.document;
  (globalThis.document as unknown as { activeElement: unknown }).activeElement =
    globalThis.document.body;

  const released: string[] = [];
  const renderer = createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
  } as unknown as Parameters<typeof createRenderer>[0]);
  const options = createOptions(overrides);
  options.input = {
    getElement: () => input as unknown as HTMLElement,
    ...overrides.input,
  };
  const app = renderer.createApp({
    setup() {
      api = useRemoteDesktopPane(options);
      return () => null;
    },
  });
  app.use(createI18n({ legacy: false }));
  app.mount({});
  return {
    api: api as RemoteDesktopPaneApi,
    options,
    input,
    released,
    async cleanup() {
      modalStack.remove("test-rdp-modal", false);
      await nextTick();
      app.unmount();
      await nextTick();
      if (previousDoc) globalThis.document = previousDoc;
      else delete (globalThis as Record<string, any>).document;
    },
  };
}

test("远程桌面共享壳层在工具栏动作后聚焦桌面，浮层与弹窗开关时释放键鼠并恢复焦点", async () => {
  const sessionError = ref("");
  const released: string[] = [];
  const ctx = mountRemotePane({
    state: { sessionError },
    input: { onRelease: () => released.push("release") },
  });
  try {
    await nextTick();
    ctx.input.focused = 0;

    const toolbarButton = { focus() {} };
    (globalThis.document as unknown as { activeElement: unknown }).activeElement = toolbarButton;
    ctx.api.cycleScaleMode();
    assert.equal(ctx.api.effectiveScaleMode.value, "none");
    assert.equal(ctx.input.focused, 1);

    (globalThis.document as unknown as { activeElement: unknown }).activeElement = toolbarButton;
    ctx.api.toggleFullscreen();
    assert.equal(ctx.input.focused, 2);

    sessionError.value = "boom";
    await nextTick();
    assert.deepEqual(released, ["release"]);
    assert.equal(ctx.input.focused, 2);

    sessionError.value = "";
    (globalThis.document as unknown as { activeElement: unknown }).activeElement =
      globalThis.document.body;
    await nextTick();
    assert.equal(ctx.input.focused, 3);

    modalStack.push("test-rdp-modal");
    await nextTick();
    assert.deepEqual(released, ["release", "release"]);
  } finally {
    await ctx.cleanup();
  }
});

test("远端写剪贴板、Ctrl+Alt+Del 与异常断开处理收敛在共享 composable", async () => {
  const warnings: unknown[][] = [];
  const sentClipboard: string[] = [];
  let cadCount = 0;
  const fedWheels: number[] = [];
  const ctx = mountRemotePane({
    clipboard: {
      writeRemoteText: async (text) => {
        if (text === "bad") throw new Error("denied");
        sentClipboard.push(text);
      },
    },
    logger: { warn: (...args) => warnings.push(args) },
    ctrlAltDel: { send: () => cadCount++ },
    wheel: {
      isTrustedOnly: true,
      stopPropagation: true,
      accumulator: { feed: (event) => fedWheels.push(event.deltaY) },
    },
  });
  try {
    await nextTick();
    await ctx.api.writeRemoteClipboard("hello");
    await ctx.api.writeRemoteClipboard("bad");
    await ctx.api.writeRemoteClipboard("");
    assert.deepEqual(sentClipboard, ["hello"]);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], "clipboard.write.failed");

    ctx.input.focused = 0;
    (globalThis.document as unknown as { activeElement: unknown }).activeElement = { focus() {} };
    ctx.api.sendCtrlAltDel();
    assert.equal(cadCount, 1);
    assert.equal(ctx.input.focused, 1);
    const foreground = ctx.options.state.foreground as Ref<boolean>;
    foreground.value = false;
    ctx.api.sendCtrlAltDel();
    assert.equal(cadCount, 1);
    foreground.value = true;

    const makeWheel = (
      overrides: { isTrusted?: boolean; deltaY?: number; deltaX?: number } = {},
    ) => {
      let prevented = false;
      let stopped = false;
      return {
        event: {
          isTrusted: true,
          deltaY: 120,
          deltaX: 0,
          preventDefault: () => {
            prevented = true;
          },
          stopPropagation: () => {
            stopped = true;
          },
          ...overrides,
        } as unknown as WheelEvent,
        flags: () => ({ prevented, stopped }),
      };
    };

    const synthetic = makeWheel({ isTrusted: false });
    ctx.api.handleDesktopWheel(synthetic.event);
    assert.equal(synthetic.flags().prevented, false);

    const horizontal = makeWheel({ deltaY: 3, deltaX: 40 });
    ctx.api.handleDesktopWheel(horizontal.event);
    assert.equal(horizontal.flags().prevented, false);

    const vertical = makeWheel();
    ctx.api.handleDesktopWheel(vertical.event);
    assert.deepEqual(vertical.flags(), { prevented: true, stopped: true });
    assert.deepEqual(fedWheels, [120]);

    ctx.options.state.sessionError.value = "";
    ctx.api.markUnexpectedDisconnect(true, true);
    assert.equal(ctx.options.state.sessionError.value, "");
    ctx.api.markUnexpectedDisconnect(false, true);
    assert.equal(ctx.options.state.sessionError.value, "vncDesktop.disconnectedUnexpectedly");
    (ctx.options.state.connectionState as unknown as Ref<{ status: string }>).value = {
      status: "closed",
    };
    ctx.options.state.sessionError.value = "";
    ctx.api.markUnexpectedDisconnect(false, true);
    assert.equal(ctx.options.state.sessionError.value, "");
  } finally {
    await ctx.cleanup();
  }
});

test("VNC 与 RDP 浮层统一共享组件并具备 dialog 语义", () => {
  const overlay = readFileSync(
    new URL("../src/components/RemoteDesktopOverlay.vue", import.meta.url),
    "utf8",
  );
  assert.match(overlay, /role="dialog"/);
  assert.match(overlay, /:aria-label="title"/);
  for (const path of ["RdpDesktopPane.vue", "VncDesktopPane.vue"]) {
    const pane = readFileSync(new URL(`../src/components/${path}`, import.meta.url), "utf8");
    assert.doesNotMatch(pane, /data-frontend-session-id/);
    assert.match(pane, /data-session-input/);
    assert.match(pane, /<RemoteDesktopOverlay/);
  }
  const vnc = readFileSync(
    new URL("../src/components/VncDesktopPane.vue", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(vnc, /\sautofocus[\s>]/);
});

test("overlayNeedsPassword 只在凭证请求确实包含 password 类型时成立", async (t) => {
  const connectionState = reactive({ status: "connected" });
  const credentialsPrompt = ref<RemoteDesktopCredentialsPrompt | null>(null);
  let overlayNeedsPassword: RemoteDesktopPaneApi["overlayNeedsPassword"] | undefined;
  const renderer = createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
  } as unknown as Parameters<typeof createRenderer>[0]);
  const app = renderer.createApp({
    setup() {
      ({ overlayNeedsPassword } = useRemoteDesktopPane(
        createOptions({
          state: {
            connectionState: ref(connectionState),
            credentialsPrompt,
          },
        }),
      ));
      return () => null;
    },
  });
  app.use(createI18n({ legacy: false }));
  app.mount({});
  t.after(() => app.unmount());

  assert.equal(overlayNeedsPassword?.value, false);
  credentialsPrompt.value = { types: ["username", "password"] };
  await nextTick();
  assert.equal(overlayNeedsPassword?.value, true);

  credentialsPrompt.value = { types: ["username"] };
  await nextTick();
  assert.equal(overlayNeedsPassword?.value, false);

  credentialsPrompt.value = null;
  connectionState.status = "closed";
  await nextTick();
  assert.equal(overlayNeedsPassword?.value, false);
});
