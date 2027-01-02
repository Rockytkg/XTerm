<script setup lang="ts">
import { ref, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { contextMenuIconFor } from "./contextMenuIcons.ts";
import {
  isContextMenuActivatable,
  isContextMenuDangerItem,
  nextActivatableMenuIndex,
  typeaheadMenuIndex,
} from "../utils/contextMenu.ts";
import type { ContextMenuEntry } from "../utils/contextMenu.ts";
import "../styles/context-menu.scss";

/**
 * 右键菜单面板：条目渲染、悬停高亮与键盘导航（方向键/Home/End 移动、
 * Enter/Space 激活、首字符跳转），与原生菜单交互一致。
 * 定位、显隐、动作分发留在 services/contextMenu.ts 与 ContextMenu.vue 里。
 */
const props = defineProps<{
  items: ContextMenuEntry[];
}>();

const emit = defineEmits<{
  activate: [item: ContextMenuEntry];
}>();

const prefix = useId();
const menuRef = ref<HTMLElement | null>(null);
const { t } = useI18n();

// 当前高亮项索引（鼠标悬停或键盘导航）；-1 表示无高亮，与原生菜单一致。
const activeIndex = ref(-1);

// 菜单内容重建（重新打开/换一批条目）时清空高亮。
watch(
  () => props.items,
  () => {
    activeIndex.value = -1;
    if (menuRef.value) menuRef.value.scrollTop = 0;
  },
);

function itemLabel(item: unknown): string {
  const entry = item as ContextMenuEntry | null | undefined;
  return entry?.labelKey ? t(entry.labelKey) : entry?.label || "";
}

function focus(): void {
  menuRef.value?.focus({ preventScroll: true });
}

// 键盘导航不经指针事件，指针移出菜单时只清掉悬停高亮。
function clearActive(): void {
  activeIndex.value = -1;
}

function moveActive(index: number): void {
  if (index < 0 || index === activeIndex.value) return;
  activeIndex.value = index;
  menuRef.value?.children[index]?.scrollIntoView({ block: "nearest" });
}

function activateItem(item: ContextMenuEntry | undefined): void {
  if (item && isContextMenuActivatable(item)) emit("activate", item);
}

function onKeydown(event: KeyboardEvent): boolean {
  const items = props.items;
  switch (event.key) {
    case "ArrowDown":
      event.preventDefault();
      moveActive(nextActivatableMenuIndex(items, activeIndex.value, 1));
      return true;
    case "ArrowUp":
      event.preventDefault();
      moveActive(nextActivatableMenuIndex(items, activeIndex.value, -1));
      return true;
    case "ArrowLeft":
    case "ArrowRight":
      // 无子菜单，但必须消费掉，避免 preserveFocus 模式下漏进终端改光标。
      event.preventDefault();
      return true;
    case "Home":
      event.preventDefault();
      moveActive(nextActivatableMenuIndex(items, -1, 1));
      return true;
    case "End":
      event.preventDefault();
      moveActive(nextActivatableMenuIndex(items, items.length, -1));
      return true;
    case "Enter": {
      // 尚未高亮时激活首项，避免键盘打开后第一次 Enter 无反应。
      event.preventDefault();
      const index =
        activeIndex.value >= 0 ? activeIndex.value : nextActivatableMenuIndex(items, -1, 1);
      activateItem(items[index]);
      return true;
    }
    case " ":
      // 阻止按钮聚焦时的原生 click 触发，激活只走这里一次。
      event.preventDefault();
      activateItem(items[activeIndex.value]);
      return true;
    default:
      // 首字符跳转（typeahead），与原生菜单的按键搜索一致。
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        moveActive(typeaheadMenuIndex(items, activeIndex.value, event.key, itemLabel));
        return true;
      }
      return false;
  }
}

defineExpose({ focus, handleNavigationKey: onKeydown });
</script>

<template>
  <main
    ref="menuRef"
    class="context-menu-surface"
    aria-label="Context menu"
    role="menu"
    :aria-activedescendant="activeIndex >= 0 ? prefix + activeIndex : undefined"
    tabindex="-1"
    @keydown.stop="onKeydown"
    @pointerleave="clearActive"
  >
    <template
      v-for="(item, index) in items"
      :key="item.id || `separator-${index}`"
    >
      <div
        v-if="item.type === 'separator'"
        class="ui-context-menu-separator"
        role="separator"
        @pointermove="clearActive"
      />
      <button
        v-else
        :id="prefix + index"
        type="button"
        class="ui-context-menu-item"
        :class="{ 'is-danger': isContextMenuDangerItem(item) }"
        :disabled="!item.enabled"
        :data-highlighted="index === activeIndex && item.enabled ? '' : undefined"
        tabindex="-1"
        role="menuitem"
        @mousedown.prevent
        @pointermove="activeIndex = item.enabled ? index : -1"
        @click="activateItem(item)"
      >
        <span
          class="ui-context-menu-icon"
          aria-hidden="true"
        >
          <component
            :is="contextMenuIconFor(item)"
            :size="19"
            stroke-width="2.05"
          />
        </span>
        <span class="ui-context-menu-label">{{ itemLabel(item) }}</span>
        <kbd
          v-if="item.shortcut"
          class="ui-context-menu-shortcut"
        >{{ item.shortcut }}</kbd>
      </button>
    </template>
  </main>
</template>
