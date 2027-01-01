import { h, renderSlot } from "vue";
import {
  AlertDialogContent as RekaAlertContent,
  DialogContent as RekaContent,
  injectDialogRootContext,
} from "reka-ui";
import { findAutofocusTarget } from "../utils/focusTarget.js";
import { isCompositionKey } from "../utils/keyboardComposition.js";

// 将缓存放在 Presence 内部，随内容卸载释放。关闭时只保留最后一次渲染的
// 插槽，外层仍由 Reka 更新 data-state 与退场动画，重开时立即恢复渲染。
export const ModalBody = {
  name: "ModalBody",
  setup(_, { slots }) {
    const { open } = injectDialogRootContext();
    let frame = null;
    return () => {
      if (open.value) frame = renderSlot(slots, "default");
      return frame;
    };
  },
};

function invokeHandler(handler, event) {
  if (Array.isArray(handler)) {
    for (const fn of handler) fn?.(event);
  } else {
    handler?.(event);
  }
}

function withStableBody(Content) {
  return {
    name: "ModalContent",
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      const rootContext = injectDialogRootContext();

      function onOpenAutoFocus(event) {
        invokeHandler(attrs.onOpenAutoFocus, event);
        if (event.defaultPrevented) return;
        const target = findAutofocusTarget(event.target);
        if (!target) return;
        event.preventDefault();
        target.focus({ preventScroll: true });
        if (typeof target.select === "function") target.select();
      }

      function onCloseAutoFocus(event) {
        invokeHandler(attrs.onCloseAutoFocus, event);
        // 关闭后的焦点交接由 modalFocusManager 在 post-flush 统一执行，阻止 Reka 自带 setTimeout 回焦。
        event.preventDefault();
      }

      function onEscapeKeyDown(event) {
        // IME 组合输入中按 Esc 是取消候选，不应关闭整个弹窗。
        if (isCompositionKey(event)) {
          event.preventDefault();
          return;
        }
        invokeHandler(attrs.onEscapeKeyDown, event);
      }

      return () => {
        const forwarded = { ...attrs };
        delete forwarded.onOpenAutoFocus;
        delete forwarded.onCloseAutoFocus;
        delete forwarded.onEscapeKeyDown;
        return h(
          Content,
          {
            ...forwarded,
            // FocusScope 跟随 open 立即出栈（父窗 focusScopesStack 同步恢复），退场 DOM 仍由 Presence 保留。
            present: rootContext.open.value,
            onOpenAutoFocus,
            onCloseAutoFocus,
            onEscapeKeyDown,
          },
          () => h(ModalBody, null, slots),
        );
      };
    },
  };
}

export const DialogContent = withStableBody(RekaContent);
export const AlertDialogContent = withStableBody(RekaAlertContent);
