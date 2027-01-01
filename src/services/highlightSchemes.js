import { invokeIpc } from "./ipc/core";

export function importTerminalHighlightSchemes(droppedPath = null) {
  return invokeIpc(
    "terminal_highlight_schemes_import",
    { droppedPath },
    { summarizeResult: (items) => items?.length },
  );
}

export function exportTerminalHighlightScheme({ name, rules }) {
  return invokeIpc(
    "terminal_highlight_schemes_export",
    { scheme: { name, rules } },
    { summarizePayload: () => ({ ruleCount: rules.length }) },
  );
}
