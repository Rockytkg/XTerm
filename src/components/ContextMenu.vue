<script setup>
import { computed, onBeforeUnmount, ref } from "vue";
import { FocusScope } from "reka-ui";
import {
  activateContextMenuItem,
  contextMenuState,
  registerContextMenuKeyHandler,
  restoreDismissedMenuFocus,
} from "../services/contextMenu";
import ContextMenuPanel from "./ContextMenuPanel.vue";

const menuRef = ref(null);

const panelStyle = computed(() => ({
  "--context-menu-x": `${contextMenuState.x}px`,
  "--context-menu-y": `${contextMenuState.y}px`,
  "--context-menu-panel-width": `${contextMenuState.width}px`,
  "--context-menu-max-height": `${contextMenuState.maxHeight}px`,
}));

function focusMenu() {
  menuRef.value?.focus({ preventScroll: true });
}

function onMenuMountAutoFocus(event) {
  // 焦点统一落 <main>，菜单项均 tabindex=-1，交给方向键而非 Tab 导航。
  event.preventDefault();
  focusMenu();
}

function onMenuUnmountAutoFocus(event) {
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
    <!-- 菜单外区域的 contextmenu 直接穿透到 document 监听器重新定位；
         面板自身阻止，避免菜单上右键抖动。 -->
    <!-- preserveFocus（终端鼠标右键）不能圈定焦点，否则会把焦点从终端 textarea 抢走。 -->
    <ContextMenuPanel
      v-if="
        contextMenuState.visible &&
          contextMenuState.items.length &&
          contextMenuState.preserveFocus
      "
      ref="menuRef"
      class="context-menu-panel"
      data-context-menu-root
      :items="contextMenuState.items"
      :style="panelStyle"
      @contextmenu.stop.prevent
      @activate="activateContextMenuItem($event.id)"
    />
    <!-- FocusScope 入 focusScopesStack 会 pause 父弹窗的圈定并在卸载后恢复；菜单项全为 tabindex=-1、
         用 aria-activedescendant 漫游且 Tab 统一关菜单，因此不开 trapped：否则菜单动作内聚焦重命名等
         目标输入框会被菜单自己的 focusin 陷阱同步拽回菜单。 -->
    <FocusScope
      v-else-if="contextMenuState.visible && contextMenuState.items.length"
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
