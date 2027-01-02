/* eslint-disable vue/one-component-per-file -- 正文缓存与内容包装器属于同一弹窗内核 */
import { defineComponent, h, renderSlot } from "vue";
import type { Component, PropType, VNode } from "vue";
import { DialogContent as RekaContent, injectDialogRootContext } from "reka-ui";
import type { DialogContentProps, FocusOutsideEvent, PointerDownOutsideEvent } from "reka-ui";
import { findAutofocusTarget } from "../utils/focusTarget.ts";
import { isCompositionKey } from "../utils/keyboardComposition.ts";

export type ModalContentOutsideEvent = PointerDownOutsideEvent | FocusOutsideEvent;

export interface ModalContentEmits {
  openAutoFocus: [event: Event];
  closeAutoFocus: [event: Event];
  escapeKeyDown: [event: KeyboardEvent];
  pointerDownOutside: [event: PointerDownOutsideEvent];
  interactOutside: [event: ModalContentOutsideEvent];
}

const modalContentEmits: {
  [K in keyof ModalContentEmits]: (...args: ModalContentEmits[K]) => boolean;
} = {
  openAutoFocus: () => true,
  closeAutoFocus: () => true,
  escapeKeyDown: () => true,
  pointerDownOutside: () => true,
  interactOutside: () => true,
};

const rekaContentProps = {
  forceMount: { type: Boolean, default: undefined },
  disableOutsidePointerEvents: { type: Boolean, default: undefined },
  asChild: { type: Boolean, default: undefined },
  as: {
    type: [String, Object, Function] as PropType<DialogContentProps["as"]>,
    default: undefined,
  },
};

// 缓存放在 Presence 内部并随内容卸载释放；关闭期间冻结 slot 输出，外层继续 Reka 退场动画。
export const ModalBody = defineComponent({
  name: "ModalBody",
  setup(_, { slots }) {
    const { open } = injectDialogRootContext();
    let frame: VNode | null = null;
    return () => {
      if (open.value) frame = renderSlot(slots, "default");
      return frame;
    };
  },
});

function withStableBody(alertMode: boolean) {
  return defineComponent({
    name: alertMode ? "ModalAlertContent" : "ModalContent",
    inheritAttrs: false,
    props: rekaContentProps,
    emits: modalContentEmits,
    setup(props, { attrs, emit, slots }) {
      const rootContext = injectDialogRootContext();
      const componentType = RekaContent as unknown as Component;

      function onOpenAutoFocus(event: Event) {
        emit("openAutoFocus", event);
        if (event.defaultPrevented) return;
        const target = findAutofocusTarget(event.target as Element | null) as
          (HTMLElement & { select?: () => void }) | null;
        if (!target) return;
        event.preventDefault();
        target.focus({ preventScroll: true });
        if (typeof target.select === "function") target.select();
      }

      function onCloseAutoFocus(event: Event) {
        emit("closeAutoFocus", event);
        // 关闭回焦由 modalStack 在 post-flush 统一执行，阻止 Reka 自带 setTimeout 回焦。
        event.preventDefault();
      }

      function onEscapeKeyDown(event: KeyboardEvent) {
        // IME 组合输入中按 Esc 是取消候选，不应关闭整个弹窗。
        if (isCompositionKey(event)) {
          event.preventDefault();
          return;
        }
        emit("escapeKeyDown", event);
      }

      // AlertDialog 不用 Reka AlertDialogContent（其 nextTick 会无视 preventDefault 强抢焦点到
      // Cancel），统一用 DialogContent 内核并阻止外部点击关闭。
      function onPointerDownOutside(event: PointerDownOutsideEvent) {
        emit("pointerDownOutside", event);
        if (alertMode) event.preventDefault();
      }

      function onInteractOutside(event: ModalContentOutsideEvent) {
        emit("interactOutside", event);
        if (alertMode) event.preventDefault();
      }

      return () => {
        const forwardedAttrs: Record<string, unknown> = { ...attrs };
        const rekaProps: Record<string, unknown> = {
          ...forwardedAttrs,
          ...props,
          ...(alertMode ? { role: "alertdialog" } : {}),
          // FocusScope 跟随 open 立即出栈，退场 DOM 仍由 Presence 保留。
          present: rootContext.open.value,
          onOpenAutoFocus,
          onCloseAutoFocus,
          onEscapeKeyDown,
          onPointerDownOutside,
          onInteractOutside,
        };
        return h(componentType, rekaProps, {
          default: () => h(ModalBody, null, slots),
        });
      };
    },
  });
}

export const DialogContent = withStableBody(false);
export const AlertDialogContent = withStableBody(true);
