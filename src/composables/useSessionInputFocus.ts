import { nextTick, onActivated, onDeactivated, onMounted, onScopeDispose, watch } from "vue";
import { modalStack } from "./modalStack.ts";
import { registerSessionInputSurface } from "../services/sessionFocusRegistry.ts";
import { createSessionFocusController } from "../services/sessionFocusController.ts";
import type { SessionFocusElement } from "../services/sessionFocusController.ts";

interface UseSessionInputFocusOptions {
  getElement: () => SessionFocusElement | null | undefined;
  focusElement?: (el: SessionFocusElement) => unknown;
  isForeground: () => boolean;
  isBlocked?: () => boolean;
  isConnected?: () => boolean;
  onWindowBlur?: () => void;
  sessionId?: string | (() => string | null | undefined);
}

// 会话键盘输入面的焦点生命周期绑定：状态与判定在 sessionFocusController 内，这里只接 Vue/DOM 事件。
export function useSessionInputFocus({
  getElement,
  focusElement,
  isForeground,
  isBlocked = () => false,
  isConnected = () => true,
  onWindowBlur,
  sessionId,
}: UseSessionInputFocusOptions) {
  const controller = createSessionFocusController({
    getElement,
    focusElement,
    isForeground,
    isConnected,
    isBlocked,
    isModalOpen: () => Boolean(modalStack.active.value),
    onWindowBlur,
  });

  const doc = getElement()?.ownerDocument || globalThis.document;
  const view = doc?.defaultView || globalThis.window;
  const windowEvents = new AbortController();
  let focusFrame: number | null = null;
  const cancelFocusFrame = () => {
    if (focusFrame === null || typeof view?.cancelAnimationFrame !== "function") return;
    view.cancelAnimationFrame(focusFrame);
    focusFrame = null;
  };
  const scheduleFocusRecheck = () => {
    if (typeof view?.requestAnimationFrame !== "function") return;
    cancelFocusFrame();
    focusFrame = view.requestAnimationFrame(() => {
      focusFrame = null;
      controller.sync();
    });
  };

  if (view?.addEventListener) {
    view.addEventListener("blur", () => controller.windowBlur(), { signal: windowEvents.signal });
    view.addEventListener(
      "focus",
      () => {
        controller.windowFocus();
        // WebKit 内核 window focus 派发早于 document.hasFocus() 就绪，下一帧复核未落地的焦点意图。
        scheduleFocusRecheck();
      },
      { signal: windowEvents.signal },
    );
  }
  doc?.addEventListener?.(
    "visibilitychange",
    () => {
      if (doc.hidden) controller.windowBlur();
      else {
        controller.windowFocus();
        scheduleFocusRecheck();
      }
    },
    { signal: windowEvents.signal },
  );

  const unregisterSurface = sessionId
    ? registerSessionInputSurface({
        sessionId: typeof sessionId === "function" ? sessionId : () => sessionId,
        focus: controller.focus,
        isForeground,
      })
    : null;

  watch(
    [isForeground, isConnected, isBlocked, () => modalStack.active.value],
    () => controller.sync(),
    {
      immediate: true,
      flush: "post",
    },
  );
  onMounted(() => {
    // terminal 实例在组件 onMounted 内同步创建，晚于 composable 的 immediate watch；
    // 输入面元素非响应式，须在全部挂载钩子结束后补一次核对。
    void nextTick(() => controller.sync());
  });
  onActivated(() => controller.activate());
  onDeactivated(() => controller.deactivate());

  onScopeDispose(() => {
    cancelFocusFrame();
    controller.dispose();
    unregisterSurface?.();
    windowEvents.abort();
  });

  return controller.focus;
}
