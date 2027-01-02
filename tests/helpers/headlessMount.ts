import { createRenderer } from "vue";
import type { App } from "vue";

// 轻量无 DOM 挂载：仅为触发组合式函数的 onMounted/onBeforeUnmount 生命周期，不渲染节点。
export function mountHeadless<T>(
  setupFn: () => T,
  beforeMount?: (app: App) => void,
): { result: T; app: App; unmount: () => void } {
  const renderer = createRenderer({
    patchProp() {},
    insert() {},
    remove() {},
    createElement: () => ({}),
    createText: (text) => ({ text }),
    createComment: (text) => ({ text }),
    setText() {},
    setElementText() {},
    parentNode: () => null,
    nextSibling: () => null,
    querySelector: () => null,
    setScopeId() {},
    cloneNode: (node) => ({ ...node }),
    insertStaticContent: () => [{}, {}],
  });
  let result!: T;
  const app = renderer.createApp({
    setup() {
      result = setupFn();
      return () => null;
    },
  });
  beforeMount?.(app);
  app.mount({});
  let unmounted = false;
  return {
    result,
    app,
    unmount: () => {
      if (!unmounted) {
        unmounted = true;
        app.unmount();
      }
    },
  };
}
