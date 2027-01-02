import { listen } from "@tauri-apps/api/event";
import { createLogger } from "../utils/logger.ts";

export type Unsubscribe = () => void;
export type MaybeAsyncUnsubscribe = Unsubscribe | Promise<Unsubscribe>;

const logger = createLogger("frontend.native.events");

function runUnsubscribe(unsubscribe: Unsubscribe, onError?: (error: unknown) => void): void {
  try {
    unsubscribe();
  } catch (error) {
    if (onError) onError(error);
    else logger.error("unsubscribe.failed", error);
  }
}

/**
 * 把 `Unsubscribe | Promise<Unsubscribe>` 归一为同步、幂等的 Unsubscribe。
 * Promise 晚到时若已退订会立即执行底层退订，兼容返回 `Promise<unlisten>` 的测试桩。
 */
export function normalizeUnsubscribe(
  subscription: MaybeAsyncUnsubscribe | null | undefined,
  onError?: (error: unknown) => void,
): Unsubscribe {
  if (!subscription) return () => {};
  if (typeof subscription === "function") {
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      runUnsubscribe(subscription, onError);
    };
  }

  let disposed = false;
  let release: Unsubscribe | null = null;
  Promise.resolve(subscription).then(
    (unsubscribe) => {
      if (typeof unsubscribe !== "function") return;
      if (disposed) runUnsubscribe(unsubscribe, onError);
      else release = unsubscribe;
    },
    (error: unknown) => {
      if (onError) onError(error);
      else logger.error("subscribe.failed", error);
    },
  );

  return () => {
    if (disposed) return;
    disposed = true;
    const pending = release;
    release = null;
    if (pending) runUnsubscribe(pending, onError);
  };
}

export interface SubscribeNativeOptions {
  onError?: (error: unknown) => void;
  onReady?: () => void;
}

/**
 * 订阅 Tauri 原生事件并同步返回幂等退订函数。
 * 内部处理 listen 异步完成前已退订的竞态，以及退订后迟到的回调屏蔽。
 */
export function subscribeNative<T>(
  event: string,
  handler: (payload: T) => void,
  options?: SubscribeNativeOptions,
): Unsubscribe {
  let disposed = false;
  const subscription = Promise.resolve().then(() =>
    listen<T>(event, (nativeEvent) => {
      if (!disposed) handler(nativeEvent.payload);
    }),
  );
  const unsubscribe = normalizeUnsubscribe(subscription, options?.onError);
  subscription.then(
    () => {
      if (!disposed) options?.onReady?.();
    },
    () => {},
  );

  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
  };
}

export interface DisposerGroup {
  add(disposer: Unsubscribe | null | undefined): Unsubscribe;
  track(subscription: MaybeAsyncUnsubscribe | null | undefined): Promise<Unsubscribe>;
  dispose(): void;
  isDisposed(): boolean;
  readonly size: number;
}

/**
 * 幂等 disposer 组：dispose 后仍 track 完成的异步订阅会立即释放。
 * track 返回的 Promise 保留订阅失败原因，供调用方需要时做启动失败回滚。
 */
export function createDisposerGroup(): DisposerGroup {
  const disposers = new Set<Unsubscribe>();
  let disposed = false;

  function add(disposer: Unsubscribe | null | undefined): Unsubscribe {
    if (typeof disposer !== "function") return () => {};
    if (disposed) {
      runUnsubscribe(disposer);
      return () => {};
    }
    let active = true;
    const entry = () => {
      if (!active) return;
      active = false;
      disposers.delete(entry);
      runUnsubscribe(disposer);
    };
    disposers.add(entry);
    return entry;
  }

  function track(subscription: MaybeAsyncUnsubscribe | null | undefined): Promise<Unsubscribe> {
    if (!subscription) return Promise.resolve(() => {});
    return Promise.resolve(subscription).then((unsubscribe) => add(unsubscribe));
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    const entries = [...disposers].reverse();
    disposers.clear();
    for (const entry of entries) entry();
  }

  return {
    add,
    track,
    dispose,
    isDisposed: () => disposed,
    get size() {
      return disposers.size;
    },
  };
}
