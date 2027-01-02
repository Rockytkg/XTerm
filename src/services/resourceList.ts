import { computed, ref, type Ref } from "vue";
import { invokeIpc } from "./ipc/core.ts";
import { createSingleFlight } from "./ipc/singleFlight.ts";

const PERSIST_DEBOUNCE_MS = 300;

export interface ResourceListOptions<T> {
  resource: string;
  normalize: (item: any) => T | null | undefined | false;
  onLoadError?: (error: unknown) => void;
  onPersistError?: (error: unknown) => void;
  afterLoad?: () => unknown;
  onLoaded?: () => void;
}

// 同一资源串行保存。日志只记录资源名，避免脚本正文和快捷命令进入日志。
export function createResourceList<T = any>({
  resource,
  normalize,
  onLoadError,
  onPersistError,
  afterLoad,
  onLoaded,
}: ResourceListOptions<T>) {
  const items = ref<T[]>([]) as Ref<T[]>;
  const loaded = ref(false);
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let persistChain: Promise<unknown> = Promise.resolve();
  const loadError = ref<Error | null>(null);
  const writable = computed(() => loaded.value && !loadError.value);
  const runLoadOnce = createSingleFlight(loadOnce);

  async function loadOnce(): Promise<void> {
    try {
      const raw = await invokeIpc<string>(
        "resource_get",
        { resource },
        {
          summarizeResult: () => ({ resource }),
        },
      );
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error(`Invalid ${resource} list`);
      const list = parsed.map((item: unknown) => normalize(item));
      if (list.some((item) => !item)) throw new Error(`Invalid ${resource} entry`);
      items.value = list as T[];
    } catch (error) {
      // 禁止空列表覆盖损坏但仍可恢复的文件。
      loadError.value = error instanceof Error ? error : new Error(String(error));
      onLoadError?.(error);
    }
    await afterLoad?.();
    loaded.value = true;
    onLoaded?.();
  }

  function load(): Promise<void> {
    if (loaded.value) return Promise.resolve();
    return runLoadOnce();
  }

  function persistNow(): Promise<unknown> {
    if (!writable.value) {
      return Promise.reject(loadError.value || new Error("Resource not loaded"));
    }
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const value = JSON.stringify(items.value, null, 2);
    const request = persistChain
      .catch(() => {})
      .then(() =>
        invokeIpc("resource_save", { resource, value }, { summarizePayload: () => ({ resource }) }),
      );
    persistChain = request;
    return request;
  }

  function schedulePersist(): void {
    if (!writable.value) return;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persistNow().catch((error: unknown) => onPersistError?.(error));
    }, PERSIST_DEBOUNCE_MS);
  }

  // debounce 窗口内还有未落盘的变更时，销毁前 flush 一次，避免修改丢失。
  function flushPendingPersist(): void {
    if (persistTimer) {
      void persistNow().catch((error: unknown) => onPersistError?.(error));
    }
  }

  return {
    flushPendingPersist,
    items,
    load,
    loaded,
    loadError,
    writable,
    persistNow,
    schedulePersist,
  };
}
