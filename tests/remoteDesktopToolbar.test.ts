import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(path: string) {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

test("VNC 与 RDP 复用共享工具栏，协议专属按钮只经 slot 注入", () => {
  const toolbar = source("src/components/RemoteDesktopToolbar.vue");
  assert.match(toolbar, /import type \{ Component \} from "vue"/);
  assert.match(toolbar, /scaleModeIcon: Component/);
  assert.match(toolbar, /<slot name="leading-actions" \/>/);
  assert.equal((toolbar.match(/<AppTooltip/g) || []).length, 5);
  assert.match(toolbar, /@click="emit\('sendClipboard'\)"/);
  assert.doesNotMatch(toolbar, /@click="void /);
  assert.doesNotMatch(toolbar, /:title=/);
  assert.match(toolbar, /<component\s+:is="scaleModeIcon"/);

  for (const [protocol, path] of [
    ["vnc", "src/components/VncDesktopPane.vue"],
    ["rdp", "src/components/RdpDesktopPane.vue"],
  ]) {
    const component = source(path);
    assert.match(component, /<RemoteDesktopToolbar/);
    assert.match(component, /@send-clipboard="sendLocalClipboard"/);
    assert.match(component, /@ctrl-alt-del="sendCtrlAltDel"/);
    assert.doesNotMatch(component, new RegExp(`${protocol}-toolbar`));
  }

  const rdp = source("src/components/RdpDesktopPane.vue");
  assert.match(rdp, /<template #leading-actions>/);
  assert.match(rdp, /v-if="clipboardSyncEnabled && clipboardStalled"/);
  assert.match(rdp, /@click="emit\('retryConnection', {}\)"/);
});

test("工具栏与浮层共享样式统一走全局 partial，不再残留前缀重复样式", () => {
  const styles = source("src/styles/remote-desktop.css");
  const entry = source("src/styles/index.css");
  assert.match(entry, /import url\("\.\/remote-desktop\.css"\);/);
  assert.match(styles, /@layer components/);
  for (const className of [
    "remote-desktop-toolbar",
    "remote-desktop-toolbar-title",
    "remote-desktop-toolbar-actions",
    "remote-desktop-overlay",
    "remote-desktop-overlay-card",
    "remote-desktop-spinner",
  ]) {
    assert.ok(styles.includes(`.${className}`), `missing ${className}`);
  }
  assert.equal((styles.match(/@keyframes/g) || []).length, 0);

  for (const path of ["src/components/VncDesktopPane.vue", "src/components/RdpDesktopPane.vue"]) {
    const component = source(path);
    for (const legacy of ["toolbar", "overlay", "spinner"]) {
      assert.doesNotMatch(component, new RegExp(`\\.(?:vnc|rdp)-${legacy}`));
    }
  }
});

test("scale modes have distinct icons", () => {
  const composable = source("src/composables/useRemoteDesktopPane.ts");
  assert.match(composable, /fit: Scaling/);
  assert.match(composable, /none: Move/);
  assert.match(composable, /clip: Crop/);
});

test("VNC retries RFB mounting after the template ref is available", () => {
  const component = source("src/components/VncDesktopPane.vue");
  assert.match(component, /onMounted\(mountRfb\)/);
});

test("VNC fullscreen overrides noVNC inline cursor hiding", () => {
  const component = source("src/components/VncDesktopPane.vue");
  assert.match(component, /&:fullscreen :deep\(canvas\)/);
  assert.match(component, /cursor: default !important/);
});

test("remote close lets the bridge finish and reconnect cancels old teardown", async (t) => {
  const { createRenderer, nextTick, ref } = await import("vue");
  const { createI18n } = await import("vue-i18n");
  const { useRemoteDesktopPane } = await import("../src/composables/useRemoteDesktopPane.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const connectionState = ref({ status: "connected" });
  const connected = ref(false);
  const url = ref("first");
  const calls: string[] = [];
  const renderer = createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
  } as unknown as Parameters<typeof createRenderer>[0]);
  const app = renderer.createApp({
    setup() {
      const { watchBridge } = useRemoteDesktopPane({
        protocol: "rdp",
        state: {
          connectionState,
          foreground: ref(true),
          frontendSessionId: ref("session-1"),
          connectionInfo: ref({ host: "desktop" }),
          connected,
          sessionError: ref(""),
        },
        scale: {
          mode: ref("fit"),
          getCurrentMode: () => "fit",
          fullscreenTarget: ref(null),
        },
        clipboard: {
          canSendLocal: () => false,
          sendLocalText: () => {},
          writeRemoteText: async () => {},
        },
        wheel: { accumulator: { feed: () => {} } },
        ctrlAltDel: { send: () => {} },
        logger: { warn: () => {} },
        onRetryConnection: () => {},
      });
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
      return () => null;
    },
  });
  app.use(createI18n({ legacy: false }));
  app.mount({});
  t.after(() => app.unmount());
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
