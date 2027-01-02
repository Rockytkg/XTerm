import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, h, nextTick, ref } from "vue";
import { DialogRoot } from "reka-ui";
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
