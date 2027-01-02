import { onActivated, onDeactivated, onScopeDispose, watch } from "vue";
import { modalStack } from "./modalStack.ts";
import { registerSessionInputSurface } from "../services/sessionFocusRegistry.ts";
import { createSessionFocusController } from "../services/sessionFocusController.ts";
import type { SessionFocusElement } from "../services/sessionFocusController.ts";

export interface UseSessionInputFocusOptions {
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

  const view = globalThis.window || getElement()?.ownerDocument?.defaultView;
  const windowEvents = new AbortController();
  if (view?.addEventListener) {
    view.addEventListener("blur", () => controller.windowBlur(), { signal: windowEvents.signal });
    view.addEventListener("focus", () => controller.windowFocus(), { signal: windowEvents.signal });
  }

  const unregisterSurface = sessionId
    ? registerSessionInputSurface({
        sessionId: typeof sessionId === "function" ? sessionId : () => sessionId,
        focus: controller.focus,
        isForeground,
      })
    : null;

  watch([isForeground, isConnected, isBlocked], () => controller.sync(), {
    immediate: true,
    flush: "post",
  });
  onActivated(() => controller.activate());
  onDeactivated(() => controller.deactivate());

  onScopeDispose(() => {
    controller.dispose();
    unregisterSurface?.();
    windowEvents.abort();
  });

  return controller.focus;
}
