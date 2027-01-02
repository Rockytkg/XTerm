<script setup lang="ts">
import { DialogContent } from "./ModalContent.ts";
import ModalPortal from "./ModalPortal.vue";
import { computed, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { storeToRefs } from "pinia";
import {
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
} from "reka-ui";
import { FileCode, Play } from "@lucide/vue";
import { useScriptExecution } from "../composables/useScriptExecution.ts";
import { useWorkspaceStore } from "../stores/workspaceStore.ts";
import { useScriptsStore } from "../stores/scriptsStore.ts";
import type { ScriptItem } from "../stores/scriptsStore.ts";
import { closeScriptRunPicker, scriptRunPickerOpen } from "../services/scripting/scriptRunPicker.ts";
import ScriptRunControls from "./ScriptRunControls.vue";
import { isActiveRun, scriptRuns } from "../services/scripting/scriptRunner.ts";

const { t } = useI18n();
const router = useRouter();
const workspace = useWorkspaceStore();
const scriptsStore = useScriptsStore();
const { scripts } = storeToRefs(scriptsStore);
const { runScriptOnActiveSession } = useScriptExecution();

const activeRuns = computed(() =>
  scriptRuns.value.filter((run) => isActiveRun(run) && run.targetSessionId === workspace.activeConnection).reverse(),
);
const availableScripts = computed(() => {
  const busy = new Set(activeRuns.value.map((run) => run.scriptId));
  return scripts.value.filter((script) => !busy.has(script.id)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
});

onMounted(() => {
  if (!scriptsStore.loaded) void scriptsStore.loadScripts();
});

function onOpenChange(open: boolean) {
  if (!open) closeScriptRunPicker();
}

function runScript(script: ScriptItem) {
  closeScriptRunPicker();
  void runScriptOnActiveSession(script);
}

function goManageScripts() {
  closeScriptRunPicker();
  router.push({ name: "scripts" });
}
</script>

<template>
  <DialogRoot
    :open="scriptRunPickerOpen"
    @update:open="onOpenChange"
  >
    <ModalPortal>
      <DialogOverlay class="dialog-overlay conn-dialog-overlay" />
      <DialogContent class="dialog-content conn-dialog dialog-editor">
        <header class="conn-dialog-header">
          <div
            class="conn-dialog-header-icon"
            aria-hidden="true"
          >
            <FileCode
              :size="16"
              stroke-width="1.8"
            />
          </div>
          <div class="flex-1 min-w-0">
            <DialogTitle class="conn-dialog-title">
              {{ t("scripts.picker.title") }}
            </DialogTitle>
            <DialogDescription class="conn-dialog-desc">
              {{ t("scripts.picker.description") }}
            </DialogDescription>
          </div>
        </header>

        <div class="conn-dialog-body script-picker-body">
          <div
            v-if="!availableScripts.length && !activeRuns.length"
            class="ui-empty-state px-[16px] py-[28px] text-base"
          >
            <p>{{ t("scripts.picker.empty") }}</p>
          </div>
          <div
            v-for="run in activeRuns"
            :key="run.runId"
            class="script-picker-item"
          >
            <ScriptRunControls :run="run" />
          </div>
          <button
            v-for="script in availableScripts"
            :key="script.id"
            type="button"
            class="script-picker-item"
            @click="runScript(script)"
          >
            <FileCode :size="16" />
            <span class="script-picker-item-name">{{ script.name || t("scripts.untitled") }}</span>
            <Play :size="14" />
          </button>
        </div>

        <footer class="conn-dialog-footer">
          <button
            type="button"
            class="ui-button-secondary"
            @click="goManageScripts"
          >
            {{ t("scripts.picker.manage") }}
          </button>
          <button
            type="button"
            class="ui-button-primary"
            @click="closeScriptRunPicker"
          >
            {{ t("actions.close") }}
          </button>
        </footer>
      </DialogContent>
    </ModalPortal>
  </DialogRoot>
</template>

<style scoped>
.script-picker-body {
  gap: 4px;
  max-height: 320px;
}

.script-picker-item {
  display: flex;
  align-items: center;
  flex: none;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border-light);
  border-radius: 6px;
  background: var(--bg-secondary);
  color: var(--text-primary);
  text-align: left;
}

button.script-picker-item {
  cursor: pointer;
}

button.script-picker-item:hover,
button.script-picker-item:focus-visible {
  border-color: var(--accent);
  outline: none;
  color: var(--accent);
  background: var(--accent-light);
}

.script-picker-item-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
