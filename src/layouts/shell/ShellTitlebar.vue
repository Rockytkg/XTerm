<script setup lang="ts">
import { computed } from "vue";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";
import { Copy as RestoreIcon, Minus, Monitor, Moon, Square, Sun, X } from "@lucide/vue";
import AppTooltip from "../../components/AppTooltip.vue";
import { useTauriWindowController } from "../../composables/useTauriWindowController.ts";
import { useWorkspaceStore } from "../../stores/workspaceStore.ts";

const { t } = useI18n();
const workspace = useWorkspaceStore();
const { preferences } = storeToRefs(workspace);
const { closeWindow, isWindowMaximized, minimizeWindow, toggleWindowMaximize } =
  useTauriWindowController();

const titlebarThemeIcon = computed(() => {
  if (preferences.value.theme === "light") return Moon;
  if (preferences.value.theme === "dark") return Monitor;
  return Sun;
});

const toggleTitlebarTheme = () => workspace.toggleTheme();
</script>

<template>
  <!-- 鼠标按下不聚焦按钮，避免终端无谓 blur；键盘 Tab/Enter 导航保持原生行为。 -->
  <header
    class="shell-titlebar"
    data-tauri-drag-region
  >
    <div
      class="titlebar-brand"
      data-tauri-drag-region="deep"
    >
      <svg
        class="titlebar-logo"
        width="18"
        height="18"
        viewBox="0 0 64 64"
        fill="none"
      >
        <rect
          width="64"
          height="64"
          rx="14"
          fill="oklch(0 0 0)"
        />
        <path
          d="M16 20l10 10-10 10"
          stroke="oklch(1 0 0)"
          stroke-width="5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <path
          d="M31 42h17"
          stroke="oklch(0.63 0.21 255)"
          stroke-width="5"
          stroke-linecap="round"
        />
      </svg>
      <span class="titlebar-appname">XTerm</span>
    </div>

    <div class="titlebar-right">
      <AppTooltip
        :content="
          preferences.theme === 'light'
            ? t('header.darkMode')
            : preferences.theme === 'dark'
              ? t('header.autoMode')
              : t('header.lightMode')
        "
        side="bottom"
      >
        <button
          type="button"
          class="titlebar-tool-button"
          @mousedown.left.prevent
          @click="toggleTitlebarTheme"
        >
          <component
            :is="titlebarThemeIcon"
            class="theme-icon"
            :size="14"
            stroke-width="1.8"
          />
        </button>
      </AppTooltip>
      <div
        class="titlebar-window-controls"
        aria-label="Window controls"
      >
        <AppTooltip
          :content="t('header.minimize')"
          side="bottom"
        >
          <button
            type="button"
            class="titlebar-window-control"
            :aria-label="t('header.minimize')"
            @mousedown.left.prevent
            @click="minimizeWindow"
          >
            <Minus
              :size="14"
              stroke-width="1.9"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          :content="isWindowMaximized ? t('header.restore') : t('header.maximize')"
          side="bottom"
        >
          <button
            type="button"
            class="titlebar-window-control"
            :aria-label="isWindowMaximized ? t('header.restore') : t('header.maximize')"
            @mousedown.left.prevent
            @click="toggleWindowMaximize"
          >
            <RestoreIcon
              v-if="isWindowMaximized"
              :size="13"
              stroke-width="1.8"
            />
            <Square
              v-else
              :size="12"
              stroke-width="1.9"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          :content="t('header.closeWindow')"
          side="bottom"
        >
          <button
            type="button"
            class="titlebar-window-control titlebar-window-close"
            :aria-label="t('header.closeWindow')"
            @mousedown.left.prevent
            @click="closeWindow"
          >
            <X
              :size="14"
              stroke-width="1.9"
            />
          </button>
        </AppTooltip>
      </div>
    </div>
  </header>
</template>
