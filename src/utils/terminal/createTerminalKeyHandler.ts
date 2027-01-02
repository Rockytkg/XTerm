import { isCompositionKey } from "../keyboardComposition.ts";
import { isMacPlatform } from "../platform.ts";
import { createShortcutRegistry } from "../shortcutRegistry.ts";

export interface TerminalKeyHandlerOptions {
  useBsBackspace: () => boolean;
  copySelection: () => unknown;
  hasSelection: () => boolean;
  pasteClipboard: () => unknown;
  sendInput: (data: string) => unknown;
  canOpenSearch: () => boolean;
  openSearch: () => unknown;
  searchShortcut: string | (() => string);
  isMac?: boolean;
}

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
}: TerminalKeyHandlerOptions) {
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
    shortcut: searchShortcut,
    when: canOpenSearch,
    stopPropagation: true,
    run: openSearch,
  });
  return (event: KeyboardEvent): boolean => {
    if (
      event.type === "keydown" &&
      event.key === "Backspace" &&
      !isCompositionKey(event) &&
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
