import { isCompositionKey } from "../keyboardComposition.js";
import { isMacPlatform } from "../platform.js";
import { createShortcutRegistry } from "../shortcutRegistry.js";

// xterm 6 在处理组合输入之前调用此回调。返回 false 只跳过 xterm，
// 只有应用实际接管的按键才应调用 preventDefault。
export function createTerminalKeyHandler({
  useBsBackspace,
  copySelection,
  hasSelection,
  pasteClipboard,
  sendInput,
  canOpenSearch,
  openSearch,
  searchShortcut,
  // 可注入便于测试；默认按运行平台判断。
  isMac = isMacPlatform(),
}) {
  const registry = createShortcutRegistry();
  registry.register({
    id: "terminal.copy",
    shortcut: "Ctrl+Shift+C",
    stopPropagation: true,
    run: copySelection,
  });
  registry.register({
    id: "terminal.copy-or-interrupt",
    shortcut: "Ctrl+C",
    stopPropagation: true,
    run: () => {
      if (hasSelection()) {
        copySelection();
        return;
      }
      sendInput("\x03");
    },
  });
  registry.register({
    id: "terminal.paste",
    shortcut: "Ctrl+Shift+V",
    stopPropagation: true,
    run: pasteClipboard,
  });
  // macOS 沿用 Cmd 系习惯；中断仍是 Ctrl+C（与系统终端一致）。
  if (isMac) {
    registry.register({
      id: "terminal.mac-copy",
      shortcut: "Cmd+C",
      // 无选中时放行给系统处理，因此不 preventDefault、不 stopPropagation。
      preventDefault: false,
      run: () => {
        if (!hasSelection()) return "continue";
        copySelection();
      },
    });
    registry.register({
      id: "terminal.mac-copy-explicit",
      shortcut: "Cmd+Shift+C",
      stopPropagation: true,
      run: copySelection,
    });
    registry.register({
      id: "terminal.mac-paste",
      shortcut: "Cmd+V",
      stopPropagation: true,
      run: pasteClipboard,
    });
  }
  registry.register({
    id: "terminal.search",
    shortcut: () => searchShortcut(),
    when: () => canOpenSearch(),
    stopPropagation: true,
    run: openSearch,
  });
  return (event) => {
    // CompositionHelper 需要 229 的 keydown 追踪 textarea 变更。
    // 其余组合按键交给浏览器，避免普通键码提前提交拼音。
    if (isCompositionKey(event)) return event.type === "keydown" && event.keyCode === 229;
    if (event.type !== "keydown") return true;
    if (
      event.key === "Backspace" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      useBsBackspace()
    ) {
      event.preventDefault();
      event.stopPropagation();
      sendInput("\x08");
      return false;
    }
    return registry.handleEvent(event);
  };
}
