import { shallowRef } from "vue";

export const modalStack = createModalStack();

export function createModalStack() {
  const layers = [];
  const active = shallowRef(null);
  const exiting = shallowRef(null);

  function push(id) {
    if (layers.includes(id)) return;
    exiting.value = null;
    layers.push(id);
    active.value = id;
  }

  function remove(id, animate = true) {
    if (exiting.value === id && !animate) exiting.value = null;
    const index = layers.indexOf(id);
    if (index < 0) return;
    layers.splice(index, 1);
    if (active.value !== id) return;
    // 返回父窗时子窗会被隐藏，无法依赖 animationend 卸载。
    // 只有最后一层可以继续留在屏幕上播放退出动画。
    exiting.value = animate && !layers.length ? id : null;
    active.value = layers.at(-1) ?? null;
  }

  return { active, exiting, push, remove };
}
