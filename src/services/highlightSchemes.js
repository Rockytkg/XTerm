import { invokeIpc } from "./ipc/core";

export function importTerminalHighlightSchemes(droppedPath = null) {
  return invokeIpc("terminal_highlight_schemes_import", { droppedPath });
}

export function exportTerminalHighlightScheme(schemeId) {
  return invokeIpc("terminal_highlight_schemes_export", { schemeId });
}
