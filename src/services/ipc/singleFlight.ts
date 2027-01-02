/**
 * 单飞（in-flight 去重）与持久缓存 Promise helper。
 * 工厂在调用时同步执行，保证 IPC 请求立即发出（调用方可在同一 tick 断言请求已发起）。
 */

export interface CachedPromiseAccessor<T> {
  (): Promise<T>;
  clear(): void;
}

export function createSingleFlight<T>(task: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return () => {
    if (inFlight) return inFlight;
    let request: Promise<T>;
    try {
      request = Promise.resolve(task());
    } catch (error) {
      return Promise.reject(error);
    }
    const tracked = request.finally(() => {
      if (inFlight === tracked) inFlight = null;
    });
    inFlight = tracked;
    return tracked;
  };
}

/**
 * 成功后持久缓存同一 Promise；默认失败清空缓存以便下次重试。
 */
export function createCachedPromise<T>(
  task: () => Promise<T>,
  options?: { clearOnError?: boolean },
): CachedPromiseAccessor<T> {
  const clearOnError = options?.clearOnError !== false;
  let cached: Promise<T> | null = null;
  const accessor = (() => {
    if (cached) return cached;
    let request: Promise<T>;
    try {
      request = Promise.resolve(task());
    } catch (error) {
      return Promise.reject(error);
    }
    cached = request;
    if (clearOnError) {
      request.then(
        () => {},
        () => {
          if (cached === request) cached = null;
        },
      );
    }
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
    let request: Promise<V>;
    try {
      request = Promise.resolve(load());
    } catch (error) {
      if (onError) return Promise.resolve(onError(error, key));
      return Promise.reject(error);
    }
    const tracked = onError
      ? request.catch((error: unknown) => {
          if (cache.get(key) === tracked) cache.delete(key);
          return onError(error, key);
        })
      : request;
    cache.set(key, tracked);
    if (!onError) {
      tracked.then(
        () => {},
        () => {
          if (cache.get(key) === tracked) cache.delete(key);
        },
      );
    }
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
