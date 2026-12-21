import { createLogger } from "./logger";

const logger = createLogger("frontend.utils.async-listeners");

export function createAsyncListenerRegistry() {
  const listeners = new Set();
  let disposed = false;

  function add(unlisten) {
    if (typeof unlisten !== "function") return null;
    if (disposed) {
      unlisten();
      return null;
    }
    listeners.add(unlisten);
    return unlisten;
  }

  function register(unlistenPromise) {
    if (typeof unlistenPromise === "function") {
      return Promise.resolve(add(unlistenPromise));
    }
    return Promise.resolve(unlistenPromise)
      .then((unlisten) => {
        return add(unlisten);
      })
      .catch((error) => {
        logger.warn("listener.register.failed", error);
        return null;
      });
  }

  function dispose() {
    disposed = true;
    listeners.forEach((unlisten) => {
      unlisten?.();
    });
    listeners.clear();
  }

  return {
    add,
    dispose,
    get disposed() {
      return disposed;
    },
    register,
  };
}

// 单个异步监听（如 getCurrentWindow().onDragDropEvent）的挂载生命周期：
// register 是异步的，attach 可能连续触发，用 in-flight Promise 去重避免重复注册；
// attachRequested 记录最终挂载目标，attach→detach→attach 不会被旧 detach 回调误取消。
// 调用方只提供订阅动作与挂载条件，日志文案经 onSubscribeError 保留在调用方。
export function createAsyncListenerLifecycle({
  canAttach = () => true,
  subscribe,
  onSubscribeError,
}) {
  let disposed = false;
  let unlisten = null;
  let attachPromise = null;
  let attachRequested = false;

  function attach() {
    if (disposed || !canAttach()) {
      detach();
      return Promise.resolve();
    }
    attachRequested = true;
    if (attachPromise) return attachPromise;
    if (unlisten) return Promise.resolve();
    let registration;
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
        if (attachRequested && canAttach()) unlisten = release;
        else release?.();
      },
      (error) => {
        attachPromise = null;
        onSubscribeError?.(error);
      },
    );
    return attachPromise;
  }

  function detach() {
    attachRequested = false;
    const release = unlisten;
    unlisten = null;
    release?.();
  }

  function dispose() {
    disposed = true;
    detach();
  }

  return { attach, detach, dispose };
}
