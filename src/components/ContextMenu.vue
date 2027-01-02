<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { FocusScope } from "reka-ui";
import {
  activateContextMenuItem,
  contextMenuState,
  registerContextMenuKeyHandler,
  restoreDismissedMenuFocus,
} from "../services/contextMenu.ts";
import ContextMenuPanel from "./ContextMenuPanel.vue";

const menuRef = ref<InstanceType<typeof ContextMenuPanel> | null>(null);

const panelStyle = computed(() => ({
  "--context-menu-x": `${contextMenuState.x}px`,
  "--context-menu-y": `${contextMenuState.y}px`,
  "--context-menu-panel-width": `${contextMenuState.width}px`,
  "--context-menu-max-height": `${contextMenuState.maxHeight}px`,
}));

function onMenuMountAutoFocus(event: Event) {
  // 菜单项均 tabindex=-1，交给方向键与 aria-activedescendant 漫游而非 Tab；
  // preserveFocus（终端鼠标右键）保持焦点在终端，不抢焦点。
  event.preventDefault();
  if (!contextMenuState.preserveFocus) menuRef.value?.focus();
}

function onMenuUnmountAutoFocus(event: Event) {
  event.preventDefault();
  restoreDismissedMenuFocus();
}

const unregisterKeyHandler = registerContextMenuKeyHandler(
  (event) => menuRef.value?.handleNavigationKey?.(event) ?? false,
);
onBeforeUnmount(unregisterKeyHandler);
</script>

<template>
  <Teleport to="body">
    <!-- FocusScope 入 focusScopesStack 暂停父弹窗圈定，不开 trapped：菜单项用漫游导航、
         Tab 直接关菜单，避免菜单动作聚焦目标输入框时被菜单 focusin 陷阱拽回。 -->
    <FocusScope
      v-if="contextMenuState.visible && contextMenuState.items.length"
      as="div"
      style="display: contents"
      @mount-auto-focus="onMenuMountAutoFocus"
      @unmount-auto-focus="onMenuUnmountAutoFocus"
    >
      <ContextMenuPanel
        ref="menuRef"
        class="context-menu-panel"
        data-context-menu-root
        :items="contextMenuState.items"
        :style="panelStyle"
        @contextmenu.stop.prevent
        @activate="activateContextMenuItem($event.id)"
      />
    </FocusScope>
  </Teleport>
</template>
