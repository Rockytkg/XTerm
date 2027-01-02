import { ref } from "vue";
import { createRuntimeId } from "../utils/runtimeIds.ts";
import { motionEnabled, readMotionDurationMs } from "../utils/motion/index.ts";

const DEFAULT_DURATION_MS = 3_200;
// loading 通常等异步结果来 updateToast；结果永远不到时兜底自动消失。
const LOADING_DURATION_MS = 600_000;
// 退场动画（toast.scss 的 motion-fade-out）结束后才把节点移出列表。
const REMOVAL_DELAY_MS = readMotionDurationMs("--motion-duration-quick", 70) + 50;
// 堆叠上限：错误风暴（如批量传输失败逐条报错）不无限堆积 DOM 与定时器。
// 超限优先移除已关闭和普通通知，最后才移除带控制按钮的脚本通知。
const MAX_TOASTS = 5;

export interface ToastItem {
  id: string;
  open: boolean;
  type: string;
  title: string;
  message: string;
  duration: number;
  run?: unknown;
  [key: string]: any;
}

export interface ShowToastOptions {
  id?: string;
  type?: string;
  title?: string;
  message?: string;
  duration?: number;
  run?: unknown;
  [key: string]: any;
}

const toasts = ref<ToastItem[]>([]);
const dismissTimers = new Map<string, number>();
let paused = false;
const remaining = new Map<string, number>();
const removalTimers = new Map<string, number>();

function clearTimer(map: Map<string, number>, id: string) {
  const timer = map.get(id);
  if (timer !== undefined) window.clearTimeout(timer);
  map.delete(id);
}

function resolveDuration({ type, duration }: { type?: string; duration?: number }): number {
  return duration ?? (type === "loading" ? LOADING_DURATION_MS : DEFAULT_DURATION_MS);
}

function scheduleDismiss(id: string, duration: number) {
  clearTimer(dismissTimers, id);
  remaining.delete(id);
  if (!Number.isFinite(duration) || duration <= 0) return;
  remaining.set(id, paused ? duration : performance.now() + duration);
  if (!paused)
    dismissTimers.set(
      id,
      window.setTimeout(() => dismissToast(id), duration),
    );
}

function setPaused(value: boolean) {
  if (paused === value) return;
  paused = value;
  const now = performance.now();
  for (const [id, time] of [...remaining]) {
    if (paused) {
      clearTimer(dismissTimers, id);
      remaining.set(id, Math.max(1, time - now));
    } else {
      scheduleDismiss(id, time);
    }
  }
}

function removeToast(id: string) {
  remaining.delete(id);
  clearTimer(dismissTimers, id);
  clearTimer(removalTimers, id);
  toasts.value = toasts.value.filter((item) => item.id !== id);
  if (!toasts.value.length) paused = false;
}

export function showToast(options: ShowToastOptions): string {
  const id = options.id || createRuntimeId();
  clearTimer(removalTimers, id);
  const toast = {
    id,
    open: true,
    type: options.type || "info",
    title: options.title || "",
    message: options.message || "",
    duration: resolveDuration(options),
    run: options.run,
  };

  toasts.value = [...toasts.value.filter((item) => item.id !== id), toast];
  if (toasts.value.length > MAX_TOASTS) {
    const older = toasts.value.slice(0, -1);
    const victim =
      older.find((item) => !item.open) ??
      older.find((item) => item.type !== "loading" && !item.run) ??
      older.find((item) => !item.run) ??
      older[0];
    removeToast(victim.id);
  }
  scheduleDismiss(id, toast.duration);
  return id;
}

function updateToast(id: string, patch: ShowToastOptions & Record<string, any>) {
  const current = toasts.value.find((toast) => toast.id === id);
  // 原 toast 已被用户手动关闭并移出列表：结果提示（成功/失败）不能因此丢失，
  // 按 patch 内容重建一条新提示。
  if (!current) {
    showToast({ id, ...patch });
    return;
  }

  const next: ToastItem = { ...current, ...patch, open: true, id };
  // 时长不能沿用旧值：loading 的兜底时长会粘到更新后的 success/error 上，
  // 导致结果提示迟迟不消失；除非 patch 显式给时长。
  next.duration = resolveDuration({ type: next.type, duration: patch.duration });
  toasts.value = toasts.value.map((toast) => (toast.id === id ? next : toast));
  clearTimer(removalTimers, id);
  scheduleDismiss(id, next.duration);
}

function dismissToast(id: string) {
  remaining.delete(id);
  clearTimer(dismissTimers, id);
  const toast = toasts.value.find((item) => item.id === id);
  if (!toast || !toast.open) return;
  if (!motionEnabled()) return removeToast(id);
  toasts.value = toasts.value.map((item) => (item.id === id ? { ...item, open: false } : item));
  clearTimer(removalTimers, id);
  removalTimers.set(
    id,
    window.setTimeout(() => removeToast(id), REMOVAL_DELAY_MS),
  );
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const timer of dismissTimers.values()) window.clearTimeout(timer);
    for (const timer of removalTimers.values()) window.clearTimeout(timer);
    remaining.clear();
    dismissTimers.clear();
    removalTimers.clear();
    toasts.value = [];
  });
}

export function useToasts() {
  return {
    setPaused,
    dismissToast,
    showToast,
    toasts,
    updateToast,
  };
}
