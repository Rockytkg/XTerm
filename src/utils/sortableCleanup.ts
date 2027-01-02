// forceFallback 拖拽可能在窗口外释放。仅在选中到取消选中之间监听兜底事件。
export function createSortableCleanup({
  classNames,
  onReset,
}: {
  classNames: string[];
  onReset: () => void;
}) {
  let listeners: AbortController | null | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function finish() {
    if (!listeners) return;
    listeners.abort();
    listeners = null;
    clearTimeout(timer);
    onReset();
  }

  function recover() {
    finish();
    // 正常结束时由 Sortable 自己清理，仅在丢失结束事件时扫描残留的拖拽副本。
    const selector = classNames.map((name) => `.${name}`).join(",");
    document
      .querySelectorAll(selector)
      .forEach((element) => element.classList.remove(...classNames));
  }

  function scheduleRecovery() {
    // 捕获阶段先于 Sortable 的释放处理，留出正常结束的时间。
    clearTimeout(timer);
    timer = setTimeout(recover, 120);
  }

  function begin() {
    finish();
    listeners = new AbortController();
    const { signal } = listeners;
    const events = window.PointerEvent
      ? ["pointerup", "pointercancel"]
      : ["mouseup", "touchend", "touchcancel"];
    for (const type of events) {
      window.addEventListener(type, scheduleRecovery, { capture: true, signal });
    }
    window.addEventListener("blur", recover, { signal });
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) recover();
      },
      { signal },
    );
  }

  return { begin, finish };
}
