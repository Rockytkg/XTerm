import { Unicode11Addon } from "@xterm/addon-unicode11";
import type { IUnicodeVersionProvider, Terminal } from "@xterm/xterm";

function createUnicode11Provider(): IUnicodeVersionProvider {
  let provider: IUnicodeVersionProvider | null = null;
  const addon = new Unicode11Addon();
  // 只捕获 addon 公开注册的 provider；此处伪 terminal 仅实现公开 unicode.register 接口，
  // 让布局与录制复用 xterm 的 Unicode 11 宽度表，无需伪造完整 Terminal 实例。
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

// 注意：上面的伪 activate 依赖 @xterm/addon-unicode11 的 activate 只调用
// terminal.unicode.register(...) 这一内部形状；升级该 addon 时必须复核，
// 否则会在模块加载期直接抛错。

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
