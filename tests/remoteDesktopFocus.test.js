import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createRenderer, nextTick, reactive, ref } from "vue";
import { createI18n } from "vue-i18n";
import { useRemoteDesktopPane } from "../src/composables/useRemoteDesktopPane.js";

function source(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

test("RDP/VNC 接入统一会话输入面、前台 prop 与释放/防冒泡门控", () => {
  const workspace = source("src/views/workspace/TerminalWorkspacePane.vue");
  for (const tag of ["VncDesktopPane", "RdpDesktopPane"]) {
    const block = workspace.match(new RegExp(`<${tag}[\\s\\S]*?/>`))?.[0] || "";
    assert.match(block, /:foreground="session\.id === foregroundSessionId"/);
  }

  const rdp = source("src/components/RdpDesktopPane.vue");
  assert.match(rdp, /foreground: \{ type: Boolean, default: true \}/);
  assert.match(rdp, /data-session-input="rdp"/);
  assert.match(rdp, /:data-frontend-session-id="props\.frontendSessionId"/);
  assert.match(rdp, /useSessionInputFocus\(\{/);
  assert.match(rdp, /event\.preventDefault\(\);\s*event\.stopPropagation\(\);/);
  assert.match(rdp, /if \(!pressed && key\) pressedKeys\.delete\(key\)/);
  assert.match(rdp, /@lostpointercapture="releasePointerButtons"/);
  assert.match(rdp, /&:focus-visible/);

  const vnc = source("src/components/VncDesktopPane.vue");
  assert.match(vnc, /foreground: \{ type: Boolean, default: true \}/);
  assert.match(vnc, /data-session-input="vnc"/);
  assert.match(vnc, /:data-frontend-session-id="props\.frontendSessionId"/);
  assert.match(vnc, /attachRemoteKeyRelease\(\{/);
  assert.doesNotMatch(vnc, /\sautofocus[\s>]/);
  assert.match(vnc, /role="dialog"/);
  assert.match(vnc, /:aria-label="overlayTitle"/);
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
