export interface CompositionKeyEventLike {
  isComposing?: boolean;
  keyCode?: number;
}

// WebKit 可能在最后一次按键前结束组合输入，此时仍会报告 229。
export function isCompositionKey(event: CompositionKeyEventLike | null | undefined): boolean {
  return !!(event && (event.isComposing || event.keyCode === 229));
}

export function shouldCommitEnter(
  event:
    | (CompositionKeyEventLike & { defaultPrevented?: boolean; preventDefault: () => void })
    | null
    | undefined,
): boolean {
  if (!event || isCompositionKey(event) || event.defaultPrevented) return false;
  event.preventDefault();
  return true;
}
