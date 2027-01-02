// 在捕获阶段观察 noVNC canvas 的键鼠（noVNC 在目标阶段 stopPropagation，冒泡监听会漏记），
// canvas 失焦时补发合成 keyup/mouseup，避免远端残留按住的修饰键或鼠标键。
export function attachRemoteKeyRelease(
  container: EventTarget & { ownerDocument?: Document | null },
  getCanvas: () => EventTarget | null | undefined,
) {
  const pressedKeys = new Map<string, { key: string; code: string; location: number }>();
  const pressedButtons = new Set<number>();
  const lastMouse = { clientX: 0, clientY: 0 };
  const events = new AbortController();
  const win = container.ownerDocument?.defaultView || globalThis;

  function release({ synthesizeKeys = true }: { synthesizeKeys?: boolean } = {}) {
    const canvas = getCanvas();
    // 先清空快照再派发合成事件，避免重入监听修改正在遍历的集合。
    const keys = [...pressedKeys.values()];
    const buttons = [...pressedButtons];
    pressedKeys.clear();
    pressedButtons.clear();
    if (!canvas) return;
    if (synthesizeKeys) {
      for (const key of keys) {
        canvas.dispatchEvent(
          new win.KeyboardEvent("keyup", { ...key, bubbles: true, cancelable: true }),
        );
      }
    }
    for (const button of buttons) {
      canvas.dispatchEvent(
        new win.MouseEvent("mouseup", {
          button,
          buttons: 0,
          clientX: lastMouse.clientX,
          clientY: lastMouse.clientY,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  }

  const onCanvas =
    (fn: (event: any) => void): EventListener =>
    (event) => {
      if (event.target === getCanvas()) fn(event);
    };
  const listeners: Array<[EventTarget, string, EventListener]> = [
    [
      container,
      "keydown",
      onCanvas((e: KeyboardEvent) => {
        const id = String(e.code || e.key || "");
        if (id)
          pressedKeys.set(id, { key: e.key || "", code: e.code || "", location: e.location || 0 });
      }),
    ],
    [
      container,
      "keyup",
      onCanvas((e: KeyboardEvent) => pressedKeys.delete(String(e.code || e.key || ""))),
    ],
    [
      container,
      "mousedown",
      onCanvas((e: MouseEvent) => {
        pressedButtons.add(e.button || 0);
        lastMouse.clientX = e.clientX || 0;
        lastMouse.clientY = e.clientY || 0;
      }),
    ],
    [container, "mouseup", onCanvas((e: MouseEvent) => pressedButtons.delete(e.button || 0))],
    [container, "focusout", onCanvas(() => release())],
    // 窗口失焦时 noVNC 自己的 _allKeysUp 会释放按键，这里只补鼠标释放并清空本地键表。
    [win, "blur", () => release({ synthesizeKeys: false })],
  ];
  for (const [target, type, handler] of listeners) {
    target.addEventListener(type, handler, { capture: true, signal: events.signal });
  }

  return {
    release,
    stop() {
      release();
      events.abort();
    },
  };
}
