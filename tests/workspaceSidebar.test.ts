import test from "node:test";
import assert from "node:assert/strict";
import { createRenderer, defineComponent, nextTick, ref } from "vue";
import { createPinia } from "pinia";
import { useWorkspaceSidebar } from "../src/composables/useWorkspaceSidebar.ts";
import {
  clampWorkspaceSidebarWidth,
  isSidebarOpenForView,
  resolveSidebarToggle,
  WORKSPACE_SIDEBAR_MAX_WIDTH,
  WORKSPACE_SIDEBAR_MIN_WIDTH,
} from "../src/utils/workspaceSidebar.ts";

function mountSidebarComposable(options: Parameters<typeof useWorkspaceSidebar>[0]) {
  const frames = new Map<number, () => void>();
  let nextFrameId = 1;
  globalThis.window = {
    requestAnimationFrame(callback: () => void) {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
    },
  } as unknown as Window & typeof globalThis;
  const flushFrames = () => {
    for (const [id, callback] of [...frames]) {
      frames.delete(id);
      callback();
    }
  };

  type MockNode = {
    parent?: MockNode | null;
    children?: MockNode[];
    type?: string;
    text?: string;
    comment?: string;
  };
  const nodeOps = {
    createElement: (type: string) => ({ type, children: [] as MockNode[] }),
    createText: (text: string) => ({ text }),
    createComment: (text: string) => ({ comment: text }),
    setText() {},
    setElementText() {},
    insert(child: MockNode, parent: MockNode) {
      parent.children!.push(child);
      child.parent = parent;
    },
    remove() {},
    patchProp() {},
    parentNode: (node: MockNode) => node?.parent ?? null,
    nextSibling: () => null,
  };
  const renderer = createRenderer(nodeOps);
  let sidebar: ReturnType<typeof useWorkspaceSidebar> | undefined;
  const app = renderer.createApp(
    defineComponent({
      setup() {
        sidebar = useWorkspaceSidebar(options);
        return () => null;
      },
    }),
  );
  app.use(createPinia());
  const root = { children: [] };
  app.mount(root);

  return {
    sidebar: sidebar as ReturnType<typeof useWorkspaceSidebar>,
    flushFrames,
    unmount() {
      app.unmount();
      delete (globalThis as { window?: Window }).window;
    },
  };
}

test("sidebar width clamps to 280..640 px and initial width is the minimum width", async () => {
  assert.equal(WORKSPACE_SIDEBAR_MIN_WIDTH, 280);
  assert.equal(WORKSPACE_SIDEBAR_MAX_WIDTH, 640);
  assert.equal(clampWorkspaceSidebarWidth(120), 280);
  assert.equal(clampWorkspaceSidebarWidth(300.4), 300);
  assert.equal(clampWorkspaceSidebarWidth(900), 640);
  assert.equal(clampWorkspaceSidebarWidth(Number.NaN), null);
  assert.equal(clampWorkspaceSidebarWidth(undefined), null);

  const isShellTab = ref(true);
  const sessionTabs = ref([{ id: "s1" }]);
  const mounted = mountSidebarComposable({ isShellTab, sessionTabs });
  const { sidebar, flushFrames } = mounted;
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
    assert.equal(sidebar.rightSidebarOpen.value, false);
    sidebar.handleWorkspaceSplitLayout([1200, 0]);
    flushFrames();
    assert.equal(sidebar.rightSidebarWidth.value, 300);

    sidebar.toggleRightSidebarView("session");
    await nextTick();
    assert.equal(sidebar.rightSidebarOpen.value, true);
    assert.equal(sidebar.rightSidebarWidth.value, 300);
  } finally {
    mounted.unmount();
  }
});

test("sidebar view rules separate service views from session-only views", async () => {
  assert.equal(isSidebarOpenForView("proxy", true, false), true);
  assert.equal(isSidebarOpenForView("session", true, false), false);
  assert.equal(isSidebarOpenForView("session", true, true), true);
  assert.equal(isSidebarOpenForView("proxy", false, false), false);
  assert.equal(isSidebarOpenForView(null, true, true), false);
  assert.equal(isSidebarOpenForView("unknown", true, true), false);

  assert.equal(resolveSidebarToggle(null, "proxy", false), "proxy");
  assert.equal(resolveSidebarToggle("proxy", "proxy", false), null);
  assert.equal(resolveSidebarToggle(null, "session", false), null);
  assert.equal(resolveSidebarToggle(null, "session", true), "session");
  assert.equal(resolveSidebarToggle("session", "unknown", true), null);

  const isShellTab = ref(true);
  const sessionTabs = ref<Array<{ id: string }>>([]);
  const mounted = mountSidebarComposable({ isShellTab, sessionTabs });
  try {
    const { sidebar } = mounted;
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
    assert.equal(sidebar.rightSidebarView.value, "proxy");
    await nextTick();
    assert.equal(sidebar.rightSidebarView.value, "proxy");
  } finally {
    mounted.unmount();
  }
});
