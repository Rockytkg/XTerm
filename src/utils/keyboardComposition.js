// WebKit 可能在最后一次按键前结束组合输入，此时仍会报告 229。
export function shouldCommitEnter(event) {
  if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return false;
  event.preventDefault();
  return true;
}
