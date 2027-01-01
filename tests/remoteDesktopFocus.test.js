import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createRenderer, nextTick, reactive, ref } from "vue";
import { createI18n } from "vue-i18n";
import { useRemoteDesktopPane } from "../src/composables/useRemoteDesktopPane.js";
import { modalStack } from "../src/composables/modalStack.js";

function mountRemotePane(overrides = {}) {
  let api;
  const input = {
    ownerDocument: null,
    isConnected: true,
    getClientRects: () => [1],
    closest: () => null,
    matches: () => false,
    contains: (node) => node === input,
    focus: () => {
      input.focused = (input.focused || 0) + 1;
      globalThis.document.activeElement = input;
    },
  };
  const previousDoc = globalThis.document;
  globalThis.document = { body: {}, activeElement: null, fullscreenElement: null };
  input.ownerDocument = globalThis.document;
  globalThis.document.activeElement = globalThis.document.body;

  const released = [];
  const renderer = createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
  });
  const app = renderer.createApp({
    setup() {
      api = useRemoteDesktopPane({
        props: reactive({ connectionState: { status: "connected" }, foreground: true }),
        protocol: "vnc",
        connected: ref(true),
        scaleMode: ref("fit"),
        sessionError: ref(""),
        credentialsPrompt: ref(null),
        getCurrentScaleMode: () => "fit",
        fullscreenTarget: ref({ requestFullscreen() {} }),
        canSendClipboard: () => false,
        sendClipboardText: () => {},
        getInputElement: () => input,
        onReleaseInputs: () => released.push("release"),
        ...overrides,
      });
      return () => null;
    },
  });
  app.use(createI18n({ legacy: false }));
  app.mount({});
  return {
    api,
    input,
    released,
    async cleanup() {
      modalStack.remove("test-rdp-modal", false);
      await nextTick();
      app.unmount();
      await nextTick();
      if (previousDoc) globalThis.document = previousDoc;
      else delete globalThis.document;
    },
  };
}

test("远程桌面共享壳层在工具栏动作后聚焦桌面，浮层与弹窗开关时释放键鼠并恢复焦点", async () => {
  const sessionError = ref("");
  const ctx = mountRemotePane({ sessionError });
  try {
    await nextTick();
    ctx.input.focused = 0;

    const toolbarButton = { focus() {} };
    globalThis.document.activeElement = toolbarButton;
    ctx.api.cycleScaleMode();
    assert.equal(ctx.api.effectiveScaleMode.value, "none");
    assert.equal(ctx.input.focused, 1);

    globalThis.document.activeElement = toolbarButton;
    ctx.api.toggleFullscreen();
    assert.equal(ctx.input.focused, 2);

    sessionError.value = "boom";
    await nextTick();
    assert.deepEqual(ctx.released, ["release"]);
    assert.equal(ctx.input.focused, 2);

    sessionError.value = "";
    globalThis.document.activeElement = globalThis.document.body;
    await nextTick();
    assert.equal(ctx.input.focused, 3);

    modalStack.push("test-rdp-modal");
    await nextTick();
    assert.deepEqual(ctx.released, ["release", "release"]);
  } finally {
    await ctx.cleanup();
  }
});

test("远程桌面模板不再输出未使用的 ID 属性，凭证浮层无原生 autofocus", () => {
  const rdp = readFileSync(
    new URL("../src/components/RdpDesktopPane.vue", import.meta.url),
    "utf8",
  );
  const vnc = readFileSync(
    new URL("../src/components/VncDesktopPane.vue", import.meta.url),
    "utf8",
  );
  for (const source of [rdp, vnc]) {
    assert.doesNotMatch(source, /data-frontend-session-id/);
    assert.match(source, /data-session-input/);
  }
  assert.doesNotMatch(vnc, /\sautofocus[\s>]/);
});

test("overlayNeedsPassword 只在凭证请求确实包含 password 类型时成立", async (t) => {
  const props = reactive({ connectionState: { status: "connected" } });
  const credentialsPrompt = ref(null);
  let overlayNeedsPassword;
  const renderer = createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
  });
  const app = renderer.createApp({
    setup() {
      ({ overlayNeedsPassword } = useRemoteDesktopPane({
        props,
        protocol: "vnc",
        connected: ref(true),
        scaleMode: ref("fit"),
        sessionError: ref(""),
        credentialsPrompt,
        getCurrentScaleMode: () => "fit",
        fullscreenTarget: ref(null),
        canSendClipboard: () => false,
        sendClipboardText: () => {},
      }));
      return () => null;
    },
  });
  app.use(createI18n({ legacy: false }));
  app.mount({});
  t.after(() => app.unmount());

  assert.equal(overlayNeedsPassword.value, false);
  credentialsPrompt.value = { types: ["username", "password"] };
  await nextTick();
  assert.equal(overlayNeedsPassword.value, true);

  credentialsPrompt.value = { types: ["username"] };
  await nextTick();
  assert.equal(overlayNeedsPassword.value, false);

  credentialsPrompt.value = null;
  props.connectionState.status = "closed";
  await nextTick();
  assert.equal(overlayNeedsPassword.value, false);
});
