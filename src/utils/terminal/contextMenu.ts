import { createContextMenuItem } from "../contextMenu.ts";

export interface TerminalContextMenuActions {
  t: (key: string) => string;
  hasSelection: boolean;
  canPaste: boolean;
  hasSearch: boolean;
  copySelection: (...args: any[]) => unknown;
  pasteClipboard: (...args: any[]) => unknown;
  selectAll: (...args: any[]) => unknown;
  clearOutput: (...args: any[]) => unknown;
  openSearch: (...args: any[]) => unknown;
}

export function createTerminalContextMenuItems({
  t,
  hasSelection,
  canPaste,
  hasSearch,
  copySelection,
  pasteClipboard,
  selectAll,
  clearOutput,
  openSearch,
}: TerminalContextMenuActions) {
  return [
    createContextMenuItem("global-cut", t("contextMenu.cut"), hasSelection, copySelection, {
      icon: "cut",
    }),
    createContextMenuItem("global-copy", t("contextMenu.copy"), hasSelection, copySelection, {
      icon: "copy",
      shortcut: "Ctrl+Shift+C",
    }),
    createContextMenuItem("global-paste", t("contextMenu.paste"), canPaste, pasteClipboard, {
      icon: "paste",
      shortcut: "Ctrl+Shift+V",
    }),
    { type: "separator" },
    createContextMenuItem("terminal-select-all", t("contextMenu.selectAll"), true, selectAll, {
      icon: "terminalSelectAll",
      shortcut: "Ctrl+A",
    }),
    createContextMenuItem("terminal-clear", t("terminal.clearOutput"), true, clearOutput, {
      icon: "clear",
    }),
    createContextMenuItem("terminal-search", t("terminal.searchPrompt"), hasSearch, openSearch, {
      icon: "search",
    }),
  ];
}
