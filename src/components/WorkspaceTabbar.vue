<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import type { Component, Ref } from "vue";
import { Plus, X } from "@lucide/vue";
import { TabsList, TabsRoot, TabsTrigger } from "reka-ui";
import ConnectDialog from "./ConnectDialog.vue";
import AppTooltip from "./AppTooltip.vue";
import MarqueeText from "./MarqueeText.vue";
import { useWorkspaceTabDragSort } from "../composables/useWorkspaceTabDragSort.ts";
import "../styles/tabbar.scss";

interface TabbarTab {
  id: string;
  name: string;
  status?: string;
}

interface TabbarSideButton {
  id: string;
  label: string;
  icon: Component;
  active?: boolean;
  disabled?: boolean;
}

const props = withDefaults(
  defineProps<{
    tabs: TabbarTab[];
    activeId?: string | null;
    allowCreateConnection?: boolean;
    connections: readonly unknown[];
    connectProtocolFilter?: string;
    newConnectionLabel?: string;
    noSessionsLabel?: string;
    closeLabel?: string;
    sideButtons?: TabbarSideButton[];
  }>(),
  {
    activeId: null,
    allowCreateConnection: true,
    connectProtocolFilter: "",
    newConnectionLabel: "New connection",
    noSessionsLabel: "No active sessions",
    closeLabel: "Close",
    sideButtons: () => [],
  },
);

const emit = defineEmits<{
  select: [id: string];
  close: [id: string];
  connect: [id: string];
  "connection-created": [payload: { id: string }];
  reorder: [order: string[]];
  "side-action": [id: string];
}>();

const connectDialogOpen = ref(false);
const closeIconProps = { size: 12, strokeWidth: 2 };
const addIconProps = { size: 14, strokeWidth: 2 };

const {
  dragging,
  isSelectionSuppressed,
  listRef: dragListRef,
} = useWorkspaceTabDragSort({
  getTabIds: currentTabIds,
  onReorder: (nextOrder) => emit("reorder", nextOrder),
});

const tabListRef = dragListRef as Ref<HTMLElement | { $el?: unknown } | null>;

function resolveTabContainer(
  target: HTMLElement | { $el?: unknown } | null,
): HTMLElement | null {
  if (target instanceof HTMLElement) return target;
  if (target && target.$el instanceof HTMLElement) return target.$el;
  return null;
}

watch(
  () => props.activeId,
  () => {
    if (dragging.value) return;
    nextTick(() => {
      const container = resolveTabContainer(tabListRef.value);
      if (!container) return;
      const active = container.querySelector(".ui-session-tab-active");
      if (!(active instanceof HTMLElement)) return;
      const targetScroll = active.offsetLeft - (container.clientWidth - active.offsetWidth) / 2;
      container.scrollTo({ left: targetScroll, behavior: "smooth" });
    });
  },
);

function currentTabIds(): string[] {
  return props.tabs.map((tab) => tab.id);
}

// Reka 在 mousedown 选中会话，提前 preventDefault 会取消选择。
function preventTabFocus(event: MouseEvent): void {
  if (event.target instanceof Element && event.target.closest('[role="tab"]')) {
    event.preventDefault();
  }
}

function selectTab(id: string | number): void {
  if (!id || isSelectionSuppressed()) return;
  emit("select", String(id));
}

function closeTab(event: MouseEvent, id: string): void {
  event.preventDefault();
  event.stopPropagation();
  if (dragging.value) return;
  emit("close", id);
}

function openConnectDialog(): void {
  connectDialogOpen.value = true;
}
</script>

<template>
  <TabsRoot
    :model-value="activeId ?? ''"
    class="workspace-tabbar"
    orientation="horizontal"
    activation-mode="manual"
    @update:model-value="selectTab"
  >
    <TabsList
      ref="tabListRef"
      as="div"
      class="workspace-tabbar-scroll"
      :class="{ 'workspace-tabbar-scroll-dragging': dragging }"
      @mousedown.left="preventTabFocus"
    >
      <TabsTrigger
        v-for="tab in tabs"
        :key="tab.id"
        as="div"
        :value="tab.id"
        class="ui-session-tab workspace-session-tab-item"
        :class="{ 'ui-session-tab-active': tab.id === activeId }"
        :data-id="tab.id"
      >
        <span
          class="ui-status-dot"
          :data-status="tab.status"
          aria-hidden="true"
        />

        <MarqueeText
          class="session-tab-label"
          :text="tab.name"
          :speed="20"
          :disabled="dragging"
        />

        <button
          type="button"
          class="tab-close-btn"
          :tabindex="tab.id === activeId ? 0 : -1"
          :aria-label="closeLabel"
          @pointerdown.stop
          @mousedown.left.stop.prevent
          @keydown.enter.space.stop
          @click="closeTab($event, tab.id)"
        >
          <X v-bind="closeIconProps" />
        </button>
      </TabsTrigger>

      <template v-if="tabs.length === 0">
        <div class="workspace-empty-tabs">
          <span>{{ noSessionsLabel }}</span>
        </div>
      </template>
    </TabsList>

    <AppTooltip
      :content="newConnectionLabel"
      side="bottom"
    >
      <button
        type="button"
        class="workspace-tabbar-tool-button"
        :aria-label="newConnectionLabel"
        @click="openConnectDialog"
      >
        <Plus v-bind="addIconProps" />
      </button>
    </AppTooltip>

    <template v-if="sideButtons.length">
      <div class="workspace-tabbar-tools">
        <AppTooltip
          v-for="button in sideButtons"
          :key="button.id"
          :content="button.label"
          side="bottom"
        >
          <button
            type="button"
            class="workspace-tabbar-tool-button"
            :class="{ 'workspace-tabbar-tool-button-active': button.active }"
            :aria-label="button.label"
            :disabled="button.disabled"
            @mousedown.left.prevent
            @click="emit('side-action', button.id)"
          >
            <component :is="button.icon" />
          </button>
        </AppTooltip>
      </div>
    </template>

    <ConnectDialog
      :open="connectDialogOpen"
      :allow-create-connection="allowCreateConnection"
      :connections="connections"
      :protocol-filter="connectProtocolFilter"
      @update:open="connectDialogOpen = $event"
      @connect="emit('connect', $event)"
      @connection-created="emit('connection-created', $event)"
    />
  </TabsRoot>
</template>
