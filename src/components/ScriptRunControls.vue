<script setup lang="ts">
import AppTooltip from "./AppTooltip.vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { Clock, Pause, Play, Square, SquareTerminal, CircleMinus } from "@lucide/vue";
import { SCRIPT_RUN_STATUS, setScriptPaused, stopScript } from "../services/scripting/scriptRunner.ts";

interface ScriptRunViewItem {
  runId?: string;
  scriptName?: string;
  targetLabel?: string;
  status?: string;
  aborted?: boolean;
}

const props = defineProps<{
  run: ScriptRunViewItem;
}>();
const { t } = useI18n();
const paused = computed(() => props.run.status === SCRIPT_RUN_STATUS.PAUSED);
const queued = computed(() => props.run.status === SCRIPT_RUN_STATUS.QUEUED);
const runId = computed(() => props.run.runId ?? "");
const toggleLabel = computed(() => t(paused.value ? "scripts.picker.resume" : "scripts.picker.pause"));
const stopLabel = computed(() => t(queued.value ? "scripts.picker.cancelQueue" : "scripts.picker.stop"));
const statusLabel = computed(() =>
  t(
    queued.value
      ? "scripts.picker.queued"
      : paused.value
        ? "scripts.picker.paused"
        : "scripts.picker.running",
  ),
);
</script>

<template>
  <div
    class="script-run"
    :data-status="run.status"
  >
    <span
      class="run-icon"
      aria-hidden="true"
    >
      <component
        :is="queued ? Clock : paused ? Pause : SquareTerminal"
        :size="17"
      />
    </span>
    <div class="run-info">
      <AppTooltip
        overflow-only
        :content="run.scriptName || ''"
        side="top"
      >
        <strong>{{ run.scriptName || t("scripts.untitled") }}</strong>
      </AppTooltip>
      <div class="run-detail">
        <span role="status">{{ statusLabel }}</span>
        <AppTooltip
          v-if="run.targetLabel"
          overflow-only
          :content="run.targetLabel"
          side="top"
        >
          <span
            class="run-target"
          >{{ run.targetLabel }}</span>
        </AppTooltip>
      </div>
    </div>
    <div
      class="run-actions"
      role="group"
      :aria-label="run.scriptName"
      @mousedown.left.prevent
    >
      <AppTooltip
        v-if="!queued"
        :content="toggleLabel"
        side="top"
      >
        <button
          type="button"
          :aria-label="toggleLabel"
          :disabled="run.aborted"
          @click="setScriptPaused(runId, !paused)"
        >
          <component
            :is="paused ? Play : Pause"
            :size="14"
            fill="currentColor"
          />
        </button>
      </AppTooltip>
      <AppTooltip
        :content="stopLabel"
        side="top"
      >
        <button
          type="button"
          class="run-stop"
          :aria-label="stopLabel"
          :disabled="run.aborted"
          @click="stopScript(runId)"
        >
          <CircleMinus
            v-if="queued"
            :size="16"
          />
          <Square
            v-else
            :size="12"
            fill="currentColor"
          />
        </button>
      </AppTooltip>
    </div>
  </div>
</template>

<style scoped>
.script-run {
  --run-color: var(--accent);

  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
  gap: 10px;
  color: var(--text-primary);
}

.script-run[data-status="paused"] {
  --run-color: var(--warning);
}

.script-run[data-status="queued"] {
  --run-color: var(--text-secondary);
}

.run-icon,
.run-actions button {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-md);
  color: var(--run-color);
  background: color-mix(in srgb, currentcolor 10%, transparent);
}

.run-info {
  flex: 1;
  min-width: 0;
  font-size: var(--font-size-md);
  line-height: 1.45;
}

.run-info strong,
.run-target {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.run-detail,
.run-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.run-detail {
  color: color-mix(in srgb, var(--run-color) 55%, var(--text-primary));
  font-size: var(--font-size-base);
  white-space: nowrap;
}

.run-target {
  color: var(--text-secondary);
  padding-inline-start: 6px;
  border-inline-start: 1px solid var(--border);
}

.run-actions button {
  border: none;
  padding: 0;
  color: var(--accent);
  cursor: pointer;
}

.run-actions .run-stop {
  color: var(--danger);
}

.run-actions button:hover {
  background: color-mix(in srgb, currentcolor 19%, transparent);
}

.run-actions button:focus-visible {
  outline: 2px solid currentcolor;
  outline-offset: 1px;
}

@media (prefers-reduced-motion: no-preference) {
  .run-actions button {
    transition: transform var(--motion-duration-quick) var(--motion-ease), background-color var(--motion-duration-quick);
  }

  .run-actions button:active {
    transform: scale(0.92);
  }
}
</style>
