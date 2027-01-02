import { getCurrentInstance, onBeforeUnmount, ref } from "vue";
import { choosePrivateKey } from "../services/credentials.ts";

// 原生文件选择器会抢走焦点，reka-ui 将其视为外部交互并关闭所在弹窗。
// 选择期间（及结束后焦点恢复前的短暂冷却内）调用方通过 keepDialogOpen 阻止弹窗关闭。
export function usePrivateKeyPicker({ cooldownMs = 150 }: { cooldownMs?: number } = {}) {
  const pickerOpen = ref(false);
  let resetTimer: number | null = null;
  let disposed = false;

  function clearResetTimer() {
    if (resetTimer) {
      window.clearTimeout(resetTimer);
      resetTimer = null;
    }
  }

  function dispose() {
    disposed = true;
    clearResetTimer();
    pickerOpen.value = false;
  }

  // 测试或工具代码中可能没有 Vue 实例上下文，仅在存在当前实例时注册生命周期钩子；
  // disposed 标志仍用于防止组件卸载后异步完成回调改写状态。
  if (getCurrentInstance()) onBeforeUnmount(dispose);

  // 返回选中的密钥内容；取消或已有选择进行中时返回 null。
  async function pickPrivateKey(title?: string) {
    if (pickerOpen.value) return null;
    clearResetTimer();
    pickerOpen.value = true;
    try {
      return await choosePrivateKey(title);
    } finally {
      if (!disposed) {
        resetTimer = window.setTimeout(() => {
          pickerOpen.value = false;
          resetTimer = null;
        }, cooldownMs);
      }
    }
  }

  function keepDialogOpen(event: Event) {
    if (pickerOpen.value) {
      event.preventDefault();
    }
  }

  return { pickerOpen, pickPrivateKey, keepDialogOpen };
}
