import { computed, ref } from "vue";
import { invokeDetailedIpc } from "./ipc/core.js";

const PERSIST_DEBOUNCE_MS = 300;

// 同一资源串行保存。日志只记录资源名，避免脚本正文和快捷命令进入日志。
export function createResourceList({
  resource,
  normalize,
  onLoadError,
  onPersistError,
  afterLoad,
  onLoaded,
}) {
  const items = ref([]);
  const loaded = ref(false);
  let persistTimer = null;
  let persistChain = Promise.resolve();
  let loadPromise = null;
  const loadError = ref(null);
  const writable = computed(() => loaded.value && !loadError.value);

  async function loadOnce() {
    try {
      const raw = await invokeDetailedIpc(
        "resource_get",
        { resource },
        {
          summarizeResult: () => ({ resource }),
        },
      );
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error(`Invalid ${resource} list`);
      const list = parsed.map(normalize);
      if (list.some((item) => !item)) throw new Error(`Invalid ${resource} entry`);
      items.value = list;
    } catch (error) {
      // 禁止空列表覆盖损坏但仍可恢复的文件。
      loadError.value = new Error(String(error));
      onLoadError?.(error);
    }
    await afterLoad?.();
    loaded.value = true;
    onLoaded?.();
  }

  function load() {
    if (loaded.value) return Promise.resolve();
    if (loadPromise) return loadPromise;
    loadPromise = loadOnce().finally(() => {
      loadPromise = null;
    });
    return loadPromise;
  }

  function persistNow() {
    if (!writable.value) return Promise.reject(loadError.value || new Error("Resource not loaded"));
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const value = JSON.stringify(items.value, null, 2);
    const request = persistChain
      .catch(() => {})
      .then(() =>
        invokeDetailedIpc(
          "resource_save",
          { resource, value },
          { summarizePayload: () => ({ resource }) },
        ),
      );
    persistChain = request;
    return request;
  }

  function schedulePersist() {
    if (!writable.value) return;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persistNow().catch((error) => onPersistError?.(error));
    }, PERSIST_DEBOUNCE_MS);
  }

  // debounce 窗口内还有未落盘的变更时，销毁前 flush 一次，避免修改丢失。
  function flushPendingPersist() {
    if (persistTimer) {
      void persistNow().catch((error) => onPersistError?.(error));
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
