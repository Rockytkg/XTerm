import { nextTick, onMounted, onScopeDispose, watch } from "vue";
import { modalStack } from "./modalStack.ts";
import { registerSessionInputSurface } from "../services/sessionFocusCoordinator.ts";
import type { SessionInputSurfaceSpec } from "../services/sessionFocusCoordinator.ts";

export type UseSessionInputFocusOptions = Omit<SessionInputSurfaceSpec, "isModalOpen">;

// 会话输入面的 Vue 绑定：注册到单一焦点协调器，响应式条件或弹窗栈变化时同步，卸载自动注销。
export function useSessionInputFocus({
  isBlocked = () => false,
  isConnected = () => true,
  ...options
}: UseSessionInputFocusOptions) {
  const handle = registerSessionInputSurface({
    ...options,
    isBlocked,
    isConnected,
    isModalOpen: () => Boolean(modalStack.active.value),
  });
  watch(
    [options.isForeground, isConnected, isBlocked, () => modalStack.active.value],
    handle.sync,
    { flush: "post" },
  );
  onMounted(() => void nextTick(handle.sync));
  onScopeDispose(handle.unregister);
  return handle.focus;
}
