import * as prettier from "prettier/standalone";
import babel from "prettier/plugins/babel";
import estree from "prettier/plugins/estree";

const plugins = [babel, estree];

export function formatScriptWithCursor(
  code: string,
  cursorOffset: number,
  options: { tabWidth?: number } = {},
): ReturnType<typeof prettier.formatWithCursor> {
  return prettier.formatWithCursor(String(code), {
    parser: "babel",
    plugins,
    semi: true,
    singleQuote: false,
    tabWidth: options.tabWidth ?? 2,
    printWidth: 100,
    trailingComma: "all",
    cursorOffset,
  });
}
