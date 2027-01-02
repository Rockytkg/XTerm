import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, h, nextTick, ref } from "vue";
import { DialogRoot } from "reka-ui";
import { createModalStack } from "../src/composables/modalStack.ts";
import { ModalBody } from "../src/components/ModalContent.ts";

test("弹窗关闭时保留最后的正文，快速重开后继续响应数据", async () => {
  const open = ref(true);
  const message = ref("first");
  const output: string[] = [];
  const nodes: object[] = [];
  const renderer = createRenderer({
    createElement: () => ({}),
    createText: () => ({}),
    insert(node: object, _: object | null, anchor: object | null | undefined) {
      nodes.splice(anchor ? nodes.indexOf(anchor) : nodes.length, 0, node);
    },
    parentNode: () => null,
    nextSibling: (node: object) => nodes[nodes.indexOf(node) + 1] ?? null,
    remove(node: object) {
      nodes.splice(nodes.indexOf(node), 1);
    },
    setElementText: (_: object, text: string) => output.push(text),
  } as unknown as Parameters<typeof createRenderer>[0]);
  const app = renderer.createApp(() =>
    h(DialogRoot, { open: open.value }, () => h(ModalBody, null, () => h("pre", message.value))),
  );
  app.mount({});
  message.value = "latest";
  await nextTick();
  open.value = false;
  message.value = "";
  await nextTick();
  message.value = "late";
  await nextTick();
  assert.deepEqual(output, ["first", "latest"]);
  open.value = true;
  message.value = "new";
  await nextTick();
  assert.equal(output.at(-1), "new");
  app.unmount();
});

test("清理确认后关闭日志，只允许日志窗退出，确认窗不能再次出现", () => {
  const stack = createModalStack();
  stack.push("logs");
  stack.push("confirm");
  stack.remove("confirm");
  assert.equal(stack.active.value, "logs");
  assert.equal(stack.exiting.value, null);
  stack.remove("logs");
  assert.equal(stack.active.value, null);
  assert.equal(stack.exiting.value, "logs");
  stack.push("logs");
  assert.equal(stack.exiting.value, null);
  stack.remove("logs", false);
  assert.equal(stack.active.value, null);
  assert.equal(stack.exiting.value, null);
});

test("中间层提前销毁，关闭顶层只恢复仍打开的父窗", () => {
  const stack = createModalStack();
  stack.push("parent");
  stack.push("editor");
  stack.push("confirm");
  stack.remove("editor", false);
  assert.equal(stack.active.value, "confirm");
  stack.remove("confirm");
  assert.equal(stack.active.value, "parent");
  assert.equal(stack.exiting.value, null);
});
