// 以 code 优先、key 兜底作为按键标识，与记录 keyup 时的查找口径保持一致。
export function keyTrackId(source) {
  return String(source?.code || source?.key || "");
}

// 纯按键跟踪状态机：不依赖 DOM，便于在 Node 中直接验证释放语义。
export function createRemoteKeyReleaseTracker({ onReset } = {}) {
  const pressed = new Map();

  function trackDown(event) {
    const id = keyTrackId(event);
    if (!id || pressed.has(id)) return false;
    pressed.set(id, {
      key: event.key || "",
      code: event.code || "",
      location: event.location || 0,
      keyCode: event.keyCode || 0,
    });
    return true;
  }

  function trackUp(eventOrId) {
    const id = typeof eventOrId === "string" ? eventOrId : keyTrackId(eventOrId);
    return pressed.delete(id);
  }

  // 先清空再回调：合成 keyup 会再次进入捕获监听，先清空可避免重入重复释放。
  function releaseAll(dispatch) {
    const entries = [...pressed.values()];
    pressed.clear();
    if (typeof dispatch === "function") {
      for (const entry of entries) dispatch(entry);
    }
    onReset?.();
    return entries.length;
  }

  function reset() {
    pressed.clear();
    onReset?.();
  }

  function size() {
    return pressed.size;
  }

  return { trackDown, trackUp, releaseAll, reset, size };
}

// 薄 DOM 适配层：在捕获阶段观察 noVNC canvas 的按键与鼠标按下（noVNC 在目标阶段
// stopPropagation，冒泡监听会漏记），canvas 失焦且窗口仍聚焦时补发合成 keyup/mouseup。
export function attachRemoteKeyRelease({
  container,
  getCanvas,
  createKeyUpEvent,
  createMouseUpEvent,
}) {
  const tracker = createRemoteKeyReleaseTracker();
  let windowHasFocus = true;
  let mouseDown = false;
  let lastMouse = { clientX: 0, clientY: 0, button: 0 };

  function createSyntheticKeyUp(entry) {
    if (createKeyUpEvent) return createKeyUpEvent(entry);
    const view = container.ownerDocument?.defaultView || globalThis;
    return new view.KeyboardEvent("keyup", {
      key: entry.key,
      code: entry.code,
      location: entry.location,
      keyCode: entry.keyCode,
      which: entry.keyCode,
      bubbles: true,
      cancelable: true,
    });
  }

  function createSyntheticMouseUp() {
    const init = {
      button: lastMouse.button,
      buttons: 0,
      clientX: lastMouse.clientX,
      clientY: lastMouse.clientY,
      bubbles: true,
      cancelable: true,
    };
    if (createMouseUpEvent) return createMouseUpEvent(init);
    const view = container.ownerDocument?.defaultView || globalThis;
    return new view.MouseEvent("mouseup", init);
  }

  function releaseMouseButtons(canvas) {
    if (!mouseDown) return;
    mouseDown = false;
    if (!canvas) return;
    canvas.dispatchEvent(createSyntheticMouseUp());
    // noVNC 旧式鼠标捕获代理挂在 window 上，窗口/容器失焦时补一条 window mouseup 让它释放捕获。
    const view = container.ownerDocument?.defaultView;
    view?.dispatchEvent?.(createSyntheticMouseUp());
  }

  function releaseInputs({ synthesizeKeys = true } = {}) {
    const canvas = getCanvas?.() || null;
    if (synthesizeKeys && canvas) {
      tracker.releaseAll((entry) => {
        canvas.dispatchEvent(createSyntheticKeyUp(entry));
      });
    } else {
      // window blur 时 noVNC 自己的 _allKeysUp 会释放按键，这里只清本地表避免重复。
      tracker.reset();
    }
    releaseMouseButtons(canvas);
  }

  function isCanvasTarget(event) {
    const canvas = getCanvas?.();
    return !!canvas && event.target === canvas;
  }

  function handleKeyDown(event) {
    if (!isCanvasTarget(event)) return;
    tracker.trackDown(event);
  }

  function handleKeyUp(event) {
    if (!isCanvasTarget(event)) return;
    tracker.trackUp(event);
  }

  function handleMouseDown(event) {
    if (!isCanvasTarget(event)) return;
    mouseDown = true;
    lastMouse = {
      clientX: event.clientX || 0,
      clientY: event.clientY || 0,
      button: event.button || 0,
    };
  }

  function handleMouseUp(event) {
    if (event.buttons === 0) mouseDown = false;
  }

  function handleFocusOut(event) {
    if (!isCanvasTarget(event)) return;
    releaseInputs({ synthesizeKeys: windowHasFocus });
  }

  function handleWindowBlur() {
    windowHasFocus = false;
    releaseInputs({ synthesizeKeys: false });
  }

  function handleWindowFocus() {
    windowHasFocus = true;
  }

  const view = container.ownerDocument?.defaultView || null;
  container.addEventListener("keydown", handleKeyDown, true);
  container.addEventListener("keyup", handleKeyUp, true);
  container.addEventListener("mousedown", handleMouseDown, true);
  container.addEventListener("mouseup", handleMouseUp, true);
  container.addEventListener("focusout", handleFocusOut, true);
  view?.addEventListener("blur", handleWindowBlur, true);
  view?.addEventListener("focus", handleWindowFocus, true);

  return {
    tracker,
    releaseInputs,
    detach() {
      container.removeEventListener("keydown", handleKeyDown, true);
      container.removeEventListener("keyup", handleKeyUp, true);
      container.removeEventListener("mousedown", handleMouseDown, true);
      container.removeEventListener("mouseup", handleMouseUp, true);
      container.removeEventListener("focusout", handleFocusOut, true);
      view?.removeEventListener("blur", handleWindowBlur, true);
      view?.removeEventListener("focus", handleWindowFocus, true);
    },
  };
}
