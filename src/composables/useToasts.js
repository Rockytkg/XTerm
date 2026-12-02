import { ref } from "vue";
import { createRuntimeId } from "../utils/runtimeIds.js";

const DEFAULT_DURATION_MS = 3_200;
// loading 通常等异步结果来 updateToast；结果永远不到时兜底自动消失。
const LOADING_DURATION_MS = 600_000;
// 退场动画（toast.scss 的 motion-toast-out）结束后才把节点移出列表。
const REMOVAL_DELAY_MS = 180;
// 堆叠上限：错误风暴（如批量传输失败逐条报错）不无限堆积 DOM 与定时器。
// 超限时淘汰最旧的非 loading 提示，loading 承载进行态最后被牺牲。
const MAX_TOASTS = 5;

const toasts = ref([]);
const dismissTimers = new Map();
const removalTimers = new Map();

function clearTimer(map, id) {
  const timer = map.get(id);
  if (timer !== undefined) window.clearTimeout(timer);
  map.delete(id);
}

function resolveDuration({ type, duration }) {
  return duration ?? (type === "loading" ? LOADING_DURATION_MS : DEFAULT_DURATION_MS);
}

function scheduleDismiss(id, duration) {
  clearTimer(dismissTimers, id);
  if (!Number.isFinite(duration) || duration <= 0) return;
  dismissTimers.set(
    id,
    window.setTimeout(() => dismissToast(id), duration),
  );
}

function evictOverflowToasts() {
  while (toasts.value.length > MAX_TOASTS) {
    const victim = toasts.value.find((toast) => toast.type !== "loading") ?? toasts.value[0];
    clearTimer(dismissTimers, victim.id);
    clearTimer(removalTimers, victim.id);
    toasts.value = toasts.value.filter((toast) => toast.id !== victim.id);
  }
}

export function showToast(options) {
  const id = options.id || createRuntimeId();
  clearTimer(removalTimers, id);
  const toast = {
    id,
    open: true,
    type: options.type || "info",
    title: options.title || "",
    message: options.message || "",
    duration: resolveDuration(options),
  };

  toasts.value = [...toasts.value.filter((item) => item.id !== id), toast];
  evictOverflowToasts();
  scheduleDismiss(id, toast.duration);
  return id;
}

function updateToast(id, patch) {
  const current = toasts.value.find((toast) => toast.id === id);
  // 原 toast 已被用户手动关闭并移出列表：结果提示（成功/失败）不能因此丢失，
  // 按 patch 内容重建一条新提示。
  if (!current) {
    showToast({ id, ...patch });
    return;
  }

  const next = { ...current, ...patch, open: true };
  // 时长不能沿用旧值：loading 的兜底时长会粘到更新后的 success/error 上，
  // 导致结果提示迟迟不消失；除非 patch 显式给时长。
  next.duration = resolveDuration({ type: next.type, duration: patch.duration });
  toasts.value = toasts.value.map((toast) => (toast.id === id ? next : toast));
  clearTimer(removalTimers, id);
  scheduleDismiss(id, next.duration);
}

function dismissToast(id) {
  clearTimer(dismissTimers, id);
  const toast = toasts.value.find((item) => item.id === id);
  if (!toast || !toast.open) return;
  toasts.value = toasts.value.map((item) => (item.id === id ? { ...item, open: false } : item));
  clearTimer(removalTimers, id);
  removalTimers.set(
    id,
    window.setTimeout(() => {
      removalTimers.delete(id);
      toasts.value = toasts.value.filter((item) => item.id !== id);
    }, REMOVAL_DELAY_MS),
  );
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const timer of dismissTimers.values()) window.clearTimeout(timer);
    for (const timer of removalTimers.values()) window.clearTimeout(timer);
    dismissTimers.clear();
    removalTimers.clear();
    toasts.value = [];
  });
}

export function useToasts() {
  return {
    dismissToast,
    showToast,
    toasts,
    updateToast,
  };
}
