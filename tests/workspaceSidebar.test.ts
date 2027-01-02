import test from "node:test";
import assert from "node:assert/strict";
import { nextTick, ref } from "vue";
import { createPinia } from "pinia";
import { useWorkspaceSidebar } from "../src/composables/useWorkspaceSidebar.ts";
import { mountHeadless } from "./helpers/headlessMount.ts";
import {
  clampWorkspaceSidebarWidth,
  isSidebarOpenForView,
  resolveSidebarToggle,
  WORKSPACE_SIDEBAR_MIN_WIDTH,
} from "../src/utils/workspaceSidebar.ts";

test("sidebar pure rules and width clamp handle invalid values", () => {
  assert.deepEqual([120, 300.4, 900, Number.NaN, undefined].map(clampWorkspaceSidebarWidth), [
    280,
    300,
    640,
    null,
    null,
  ]);
  const openCases: Array<[string | null, boolean, boolean, boolean]> = [
    ["proxy", true, false, true],
    ["session", true, false, false],
    ["session", true, true, true],
    ["proxy", false, false, false],
    [null, true, true, false],
    ["unknown", true, true, false],
  ];
  for (const [view, shell, hasSession, expected] of openCases) {
    assert.equal(isSidebarOpenForView(view, shell, hasSession), expected);
  }
  const toggleCases: Array<[string | null, string | null, boolean, string | null]> = [
    [null, "proxy", false, "proxy"],
    ["proxy", "proxy", false, null],
    [null, "session", false, null],
    [null, "session", true, "session"],
    ["session", "unknown", true, null],
  ];
  for (const [current, target, hasSession, expected] of toggleCases) {
    assert.equal(resolveSidebarToggle(current, target, hasSession), expected);
  }
});

test("sidebar width persists while closed and session-only view closes when session disappears", async () => {
  const frames = new Map<number, () => void>();
  let nextFrameId = 1;
  globalThis.window = {
    requestAnimationFrame(callback: () => void) {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => void frames.delete(id),
  } as unknown as Window & typeof globalThis;
  const flushFrames = () => {
    for (const [id, cb] of [...frames]) {
      frames.delete(id);
      cb();
    }
  };

  const sessionTabs = ref<Array<{ id: string }>>([{ id: "s1" }]);
  const { result: sidebar, unmount } = mountHeadless(
    () => useWorkspaceSidebar({ isShellTab: ref(true), sessionTabs }),
    (app) => app.use(createPinia()),
  );
  try {
    assert.equal(sidebar.rightSidebarWidth.value, WORKSPACE_SIDEBAR_MIN_WIDTH);
    assert.equal(sidebar.rightSidebarOpen.value, false);
    sidebar.toggleRightSidebarView("session");
    await nextTick();
    assert.equal(sidebar.rightSidebarOpen.value, true);

    sidebar.handleWorkspaceSplitLayout([900, 300.4]);
    flushFrames();
    assert.equal(sidebar.rightSidebarWidth.value, 300);

    sidebar.toggleRightSidebarView("session");
    await nextTick();
    sidebar.handleWorkspaceSplitLayout([1200, 0]);
    flushFrames();
    assert.deepEqual(
      [sidebar.rightSidebarOpen.value, sidebar.rightSidebarWidth.value],
      [false, 300],
    );

    sessionTabs.value = [];
    await nextTick();
    sidebar.toggleRightSidebarView("session");
    assert.equal(sidebar.rightSidebarView.value, null);
    sidebar.toggleRightSidebarView("file-service");
    assert.equal(sidebar.rightSidebarView.value, "file-service");
    sessionTabs.value = [{ id: "s1" }];
    await nextTick();
    sidebar.toggleRightSidebarView("session");
    assert.equal(sidebar.rightSidebarView.value, "session");
    sessionTabs.value = [];
    await nextTick();
    assert.equal(sidebar.rightSidebarView.value, null);

    sidebar.toggleRightSidebarView("proxy");
    await nextTick();
    assert.equal(sidebar.rightSidebarView.value, "proxy");
  } finally {
    unmount();
    delete (globalThis as { window?: Window }).window;
  }
});
