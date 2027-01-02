import { nextTick, ref, watch } from "vue";
import type { Ref } from "vue";
import Sortable from "sortablejs";
import type { SortableInstance } from "sortablejs";
import { getSortableMotion, motionEnabled } from "../utils/motion/index.ts";
import { createSortableCleanup } from "../utils/sortableCleanup.ts";
import { sameOrder } from "../utils/listOrder.ts";

const ORDER_SEPARATOR = "\u001f";
const CLICK_SUPPRESS_MS = 180;
const DEFAULT_CLASS_NAMES = {
  chosen: "session-card-sortable-chosen",
  ghost: "session-card-sortable-ghost",
  drag: "session-card-sortable-drag",
  fallback: "session-card-sortable-fallback",
};

// template ref 可能指向组件实例（如 reka-ui 的 TabsList），统一取回 HTMLElement。
function elementFromRef(templateRef: Ref<any>) {
  const value = templateRef.value;
  if (!value) return null;
  if (value instanceof HTMLElement) return value;
  return value.$el instanceof HTMLElement ? value.$el : null;
}

// 列表拖拽排序的共享骨架：Sortable 实例生命周期、DOM 顺序与数据顺序同步、
// 拖拽释放后的状态类清理、拖拽后 180ms 内的误触点击抑制。各视图的差异
// （id 来源、拖拽选项、状态类名、enabled 开关、持久化回调）全部经参数注入；
// onReorder 抛错时由 onReorderError 统一兜底提示。
export function useSortableList({
  listRef,
  ids,
  draggable,
  filter,
  delay,
  delayOnTouchOnly,
  direction,
  scrollSensitivity = 48,
  scrollSpeed = 14,
  swapThreshold = 0.62,
  minItems = 2,
  classNames = DEFAULT_CLASS_NAMES,
  onReorder,
  onReorderError,
}: {
  listRef: Ref<any>;
  ids: () => string[];
  draggable?: string;
  filter?: string;
  delay?: number;
  delayOnTouchOnly?: boolean;
  direction?: string;
  scrollSensitivity?: number;
  scrollSpeed?: number;
  swapThreshold?: number;
  minItems?: number;
  classNames?: { chosen: string; ghost: string; drag: string; fallback: string };
  onReorder: (nextOrder: string[]) => unknown | Promise<unknown>;
  onReorderError?: (error: unknown) => void;
}) {
  const dragging = ref(false);
  let sortable: SortableInstance | null = null;
  let suppressUntil = 0;
  const sortableCleanup = createSortableCleanup({
    classNames: [classNames.chosen, classNames.ghost, classNames.drag, classNames.fallback],
    onReset: () => {
      dragging.value = false;
    },
  });

  function isClickSuppressed() {
    return dragging.value || performance.now() < suppressUntil;
  }

  function consumeSuppressedClick() {
    if (!isClickSuppressed()) return false;
    suppressUntil = 0;
    return true;
  }

  function syncSortableOrder() {
    if (!sortable || dragging.value) return;
    const orderedIds = ids();
    const domOrder = sortable.toArray().filter(Boolean);
    sortable.option("disabled", orderedIds.length < minItems);
    if (!sameOrder(domOrder, orderedIds)) {
      sortable.sort(orderedIds, false);
    }
  }

  function createSortable() {
    const list = elementFromRef(listRef);
    if (!list) return;

    sortable = Sortable.create(list, {
      ...getSortableMotion(),
      draggable,
      dataIdAttr: "data-id",
      // sortablejs 用 `name in options` 判定是否套用默认值，direction 传
      // undefined 会顶掉默认的横竖自动检测，因此仅在显式指定时透传。
      ...(direction ? { direction } : {}),
      delay,
      delayOnTouchOnly,
      touchStartThreshold: 4,
      fallbackClass: classNames.fallback,
      fallbackTolerance: 5,
      forceFallback: true,
      fallbackOnBody: true,
      scroll: true,
      bubbleScroll: false,
      scrollSensitivity,
      scrollSpeed,
      swapThreshold,
      ghostClass: classNames.ghost,
      chosenClass: classNames.chosen,
      dragClass: classNames.drag,
      filter,
      preventOnFilter: false,
      onChoose: sortableCleanup.begin,
      onUnchoose: sortableCleanup.finish,
      onStart() {
        dragging.value = true;
      },
      async onEnd() {
        const nextOrder = sortable?.toArray().filter(Boolean) ?? [];
        suppressUntil = performance.now() + CLICK_SUPPRESS_MS;

        if (!sameOrder(nextOrder, ids())) {
          try {
            await onReorder(nextOrder);
          } catch (error) {
            onReorderError?.(error);
          }
        }

        nextTick(syncSortableOrder);
      },
    });

    syncSortableOrder();
  }

  function destroySortable() {
    sortable?.destroy();
    sortable = null;
    sortableCleanup.finish();
    // sortableCleanup.finish 在监听已释放时会跳过重置回调，这里必须显式复位，
    // 否则残留 dragging=true 会让 isClickSuppressed 永久吞掉列表点击。
    dragging.value = false;
    suppressUntil = 0;
  }

  // 模板引用随列表挂载、切换布局和空状态变化，清理函数也会在组件卸载时执行。
  watch(
    listRef,
    (_, __, onCleanup) => {
      createSortable();
      onCleanup(destroySortable);
    },
    { flush: "post" },
  );

  watch(() => ids().join(ORDER_SEPARATOR), syncSortableOrder, {
    flush: "post",
  });

  watch(motionEnabled, () => {
    sortable?.option("animation", getSortableMotion().animation);
  });

  return { dragging, isClickSuppressed, consumeSuppressedClick };
}
