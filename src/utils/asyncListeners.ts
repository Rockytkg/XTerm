import type { MaybeAsyncUnsubscribe, Unsubscribe } from "../services/nativeEvents.ts";

export interface AsyncListenerLifecycleOptions {
  canAttach?: () => boolean;
  subscribe: () => MaybeAsyncUnsubscribe;
  onSubscribeError?: (error: unknown) => void;
}

// 单个异步监听（如 getCurrentWindow().onDragDropEvent）的挂载生命周期：
// register 是异步的，attach 可能连续触发，用 in-flight Promise 去重避免重复注册；
// attachRequested 记录最终挂载目标，attach→detach→attach 不会被旧 detach 回调误取消。
export function createAsyncListenerLifecycle({
  canAttach = () => true,
  subscribe,
  onSubscribeError,
}: AsyncListenerLifecycleOptions) {
  let disposed = false;
  let unlisten: Unsubscribe | null = null;
  let attachPromise: Promise<void> | null = null;
  let attachRequested = false;

  function attach(): Promise<void> {
    if (disposed || !canAttach()) {
      detach();
      return Promise.resolve();
    }
    attachRequested = true;
    if (attachPromise) return attachPromise;
    if (unlisten) return Promise.resolve();
    let registration: MaybeAsyncUnsubscribe;
    try {
      registration = subscribe();
    } catch (error) {
      onSubscribeError?.(error);
      return Promise.resolve();
    }
    // 只由注册完成回调决定订阅归属，避免每次 detach 都追加一个异步清理。
    attachPromise = Promise.resolve(registration).then(
      (release) => {
        attachPromise = null;
        const releaseFn: Unsubscribe | undefined =
          typeof release === "function" ? release : undefined;
        if (attachRequested && canAttach() && releaseFn) unlisten = releaseFn;
        else releaseFn?.();
      },
      (error: unknown) => {
        attachPromise = null;
        onSubscribeError?.(error);
      },
    );
    return attachPromise;
  }

  function detach(): void {
    attachRequested = false;
    const release = unlisten;
    unlisten = null;
    release?.();
  }

  function dispose(): void {
    disposed = true;
    detach();
  }

  return { attach, detach, dispose };
}
