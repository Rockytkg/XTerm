// 在两个版本的 WebView2 DevTools 控制台分别运行本文件，回到终端复现，
// 再执行 stopTerminalImeTrace()。只保留最近 100 个事件，不读取按键字符、输入值或选区。
(() => {
  window.stopTerminalImeTrace?.();
  const controller = new AbortController();
  const rows = [];
  let previous = performance.now();

  function capture(event) {
    const target = event.target;
    const terminal = target?.matches?.(".xterm-helper-textarea");
    if (!terminal && target !== window && event.type !== "visibilitychange") return;
    const now = performance.now();
    const row = {
      gapMs: Math.round(now - previous),
      event: terminal ? event.type : "window." + event.type,
      visible: !document.hidden,
      documentFocused: document.hasFocus(),
      terminalActive: !!document.activeElement?.matches(".xterm-helper-textarea"),
      composing: event.isComposing,
      ime229: event.type === "keydown" ? event.keyCode === 229 : undefined,
      inputType: event.inputType,
    };
    previous = now;
    rows.push(row);
    if (rows.length > 100) rows.shift();
    // 捕获阶段早于 xterm 的处理，等事件分发完成后再读取消状态及焦点样式。
    queueMicrotask(() => {
      if (event.cancelable) row.prevented = event.defaultPrevented;
      if (terminal) row.xtermFocused = target.closest(".xterm")?.classList.contains("focus");
    });
  }

  for (const type of [
    "focus",
    "blur",
    "visibilitychange",
    "keydown",
    "compositionstart",
    "compositionend",
    "beforeinput",
    "input",
  ]) {
    window.addEventListener(type, capture, {
      capture: true,
      passive: true,
      signal: controller.signal,
    });
  }
  window.stopTerminalImeTrace = () => {
    controller.abort();
    delete window.stopTerminalImeTrace;
    console.table(rows);
  };
})();
