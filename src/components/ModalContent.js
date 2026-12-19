import { defineComponent, h, renderSlot } from "vue";
import {
  AlertDialogContent as RekaAlertContent,
  DialogContent as RekaContent,
  injectDialogRootContext,
} from "reka-ui";

// 将缓存放在 Presence 内部，随内容卸载释放。关闭时只保留最后一次渲染的
// 插槽，外层仍由 Reka 更新 data-state、焦点和动画，重开时立即恢复渲染。
export const ModalBody = defineComponent({
  name: "ModalBody",
  setup(_, { slots }) {
    const { open } = injectDialogRootContext();
    let frame = null;
    return () => {
      if (open.value) frame = renderSlot(slots, "default");
      return frame;
    };
  },
});

function withStableBody(Content) {
  const Wrapper = (attrs, { slots }) => h(Content, attrs, () => h(ModalBody, null, slots));
  Wrapper.inheritAttrs = false;
  return Wrapper;
}

export const DialogContent = withStableBody(RekaContent);
export const AlertDialogContent = withStableBody(RekaAlertContent);
