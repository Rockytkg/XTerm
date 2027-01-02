import { Unicode11Addon } from "@xterm/addon-unicode11";
import type { IUnicodeVersionProvider, Terminal } from "@xterm/xterm";

function createUnicode11Provider(): IUnicodeVersionProvider {
  let provider: IUnicodeVersionProvider | null = null;
  const addon = new Unicode11Addon();
  // 伪 terminal 仅实现 unicode.register 以复用 Unicode 11 宽度表；升级 addon 须确认
  // activate 仍只调用 register，否则模块加载期直接抛错。
  const minimalTerminal = {
    unicode: {
      register(value: IUnicodeVersionProvider) {
        provider = value;
      },
    },
  } as unknown as Terminal;
  addon.activate(minimalTerminal);
  addon.dispose();
  if (!provider) throw new Error("Unicode 11 provider was not registered");
  return provider;
}

const unicode11Provider = createUnicode11Provider();

export function getTerminalCodePointWidth(codePoint: number): number {
  return unicode11Provider.wcwidth(codePoint);
}

export function getTerminalTextWidth(value: unknown): number {
  const text = String(value ?? "");
  let width = 0;
  let hasBaseCell = false;
  for (const character of text) {
    const characterWidth = getTerminalCodePointWidth(character.codePointAt(0) ?? 0);
    if (characterWidth === 0 && !hasBaseCell) {
      width += 1;
      continue;
    }
    width += characterWidth;
    if (characterWidth > 0) hasBaseCell = true;
  }
  return width;
}
