/**
 * 单飞（in-flight 去重）与持久缓存 Promise helper。
 * 工厂在调用时同步执行，保证 IPC 请求立即发出（调用方可在同一 tick 断言请求已发起）。
 */

interface CachedPromiseAccessor<T> {
  (): Promise<T>;
  clear(): void;
}

function invokeTask<T>(task: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(task());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function createSingleFlight<T>(task: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return () => {
    if (inFlight) return inFlight;
    const request = invokeTask(task);
    const tracked = request.finally(() => {
      if (inFlight === tracked) inFlight = null;
    });
    inFlight = tracked;
    return tracked;
  };
}

/**
 * 成功后持久缓存同一 Promise；失败清空缓存以便下次重试。
 */
export function createCachedPromise<T>(task: () => Promise<T>): CachedPromiseAccessor<T> {
  let cached: Promise<T> | null = null;
  const accessor = (() => {
    if (cached) return cached;
    const request = invokeTask(task);
    cached = request;
    request.then(
      () => {},
      () => {
        if (cached === request) cached = null;
      },
    );
    return request;
  }) as CachedPromiseAccessor<T>;
  accessor.clear = () => {
    cached = null;
  };
  return accessor;
}

/**
 * 按键缓存持久 Promise：拒绝时自动删除对应键；提供 onError 时把失败降级为兜底值返回。
 */
export function createKeyedCache<K, V>(options?: { onError?: (error: unknown, key: K) => V }) {
  const cache = new Map<K, Promise<V>>();
  const onError = options?.onError;
  function get(key: K, load: () => Promise<V>): Promise<V> {
    const existing = cache.get(key);
    if (existing) return existing;
    const request = invokeTask(load);
    const tracked = request.catch((error: unknown) => {
      if (cache.get(key) === tracked) cache.delete(key);
      if (onError) return onError(error, key);
      throw error;
    });
    cache.set(key, tracked);
    return tracked;
  }
  return {
    get,
    clear(key?: K) {
      if (key === undefined) cache.clear();
      else cache.delete(key);
    },
  };
}
