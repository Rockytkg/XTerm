import { nextTick, onActivated, onDeactivated, onMounted, onScopeDispose, watch } from "vue";
import { modalStack } from "./modalStack.ts";
import { registerSessionInputSurface } from "../services/sessionFocusCoordinator.ts";
import type { SessionInputSurfaceSpec } from "../services/sessionFocusCoordinator.ts";

export type UseSessionInputFocusOptions = Omit<SessionInputSurfaceSpec, "isModalOpen">;

// 会话输入面的 Vue 绑定：KeepAlive 激活态并入前台判定（离开即释放焦点），卸载自动注销。
// 挂载初次同步放到 nextTick：post watch 先于 onMounted 钩子执行，而 xterm 实例在 onMounted 才创建。
export function useSessionInputFocus({
  isBlocked = () => false,
  isConnected = () => true,
  ...options
}: UseSessionInputFocusOptions) {
  let activated = true;
  const handle = registerSessionInputSurface({
    ...options,
    isForeground: () => activated && options.isForeground(),
    isBlocked,
    isConnected,
    isModalOpen: () => Boolean(modalStack.active.value),
  });
  watch(
    [options.isForeground, isConnected, isBlocked, () => modalStack.active.value],
    handle.sync,
    { flush: "post" },
  );
  const syncAfterRender = () => void nextTick(handle.sync);
  onMounted(syncAfterRender);
  onActivated(() => {
    activated = true;
    syncAfterRender();
  });
  onDeactivated(() => {
    activated = false;
    handle.sync();
  });
  onScopeDispose(handle.unregister);
  return handle.focus;
}
