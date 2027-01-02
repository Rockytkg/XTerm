import { invokeIpc } from "./ipc/core.ts";

export interface HighlightSchemeInput {
  name: string;
  rules: unknown[];
}

export function importTerminalHighlightSchemes(
  droppedPath: string | null = null,
): Promise<Array<Record<string, any>>> {
  return invokeIpc<Array<Record<string, any>>>(
    "terminal_highlight_schemes_import",
    { droppedPath },
    { summarizeResult: (items) => items?.length },
  );
}

export function exportTerminalHighlightScheme({
  name,
  rules,
}: HighlightSchemeInput): Promise<string | null> {
  return invokeIpc<string | null>(
    "terminal_highlight_schemes_export",
    { scheme: { name, rules } },
    { summarizePayload: () => ({ ruleCount: rules.length }) },
  );
}
