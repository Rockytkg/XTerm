<script lang="ts">
import { getNetworkInterfaces } from "../../services/proxy.ts";
import type { NetworkInterfaceInfo } from "../../services/proxy.ts";

interface InterfaceOption {
  value: string;
  label: string;
  disabled?: boolean;
}

type InterfaceEntry = NetworkInterfaceInfo & { isLoopback?: boolean };

let pending: Promise<NetworkInterfaceInfo[]> | undefined;
function loadInterfaces(): Promise<NetworkInterfaceInfo[]> {
  pending ??= getNetworkInterfaces().finally(() => {
    pending = undefined;
  });
  return pending;
}
</script>

<script setup lang="ts">
import AppTooltip from "../AppTooltip.vue";
import { computed, onMounted, shallowRef, ref } from "vue";
import { useI18n } from "vue-i18n";
import { RefreshCw } from "@lucide/vue";
import UiSelect from "../UiSelect.vue";

const props = withDefaults(defineProps<{ bindIp?: string; disabled?: boolean }>(), {
  bindIp: "",
  disabled: false,
});
const emit = defineEmits<{
  "update:bindIp": [bindIp: string];
}>();
const { t } = useI18n();
const interfaces = shallowRef<InterfaceEntry[]>([]);
const refreshing = ref(true);
const failed = ref(false);
const refreshLabel = computed(() => t("sidebar.network.refreshInterfaces"));
const options = computed<InterfaceOption[]>(() => {
  const result: InterfaceOption[] = [
    { value: "0.0.0.0", label: t("sidebar.network.all") },
    { value: "::", label: t("sidebar.network.allV6") },
    ...interfaces.value.map(({ ip, name, isLoopback }) => {
      const value = ip || "";
      return {
        value,
        label: value + " · " + (isLoopback ? t("sidebar.network.local") : name),
      };
    }),
  ];
  const value = props.bindIp;
  if (value && !result.some((item) => item.value === value)) {
    const label =
      refreshing.value || failed.value
        ? value
        : value + " · " + t("sidebar.network.staleInterface");
    result.unshift({ value, label, disabled: true });
  }
  return result;
});

async function refresh(): Promise<void> {
  refreshing.value = true;
  failed.value = false;
  try {
    interfaces.value = await loadInterfaces();
  } catch {
    failed.value = true;
  } finally {
    refreshing.value = false;
  }
}
onMounted(refresh);
</script>

<template>
  <div class="workspace-sidebar-pref-row workspace-sidebar-pref-row-stack">
    <div class="workspace-sidebar-pref-head">
      <div class="workspace-sidebar-pref-text">
        <span class="workspace-sidebar-pref-label">{{ t("sidebar.network.bindIp") }}</span>
        <span class="workspace-sidebar-pref-hint">{{ t("sidebar.network.bindIpHint") }}</span>
      </div>
      <AppTooltip
        :content="refreshLabel"
        side="top"
      >
        <button
          type="button"
          class="ui-icon-button shrink-0"
          :aria-label="refreshLabel"
          :disabled="disabled || refreshing"
          @click="refresh"
        >
          <RefreshCw
            :size="14"
            stroke-width="1.9"
            :class="{ 'animate-spin': refreshing }"
          />
        </button>
      </AppTooltip>
    </div>
    <UiSelect
      :model-value="bindIp"
      :options="options"
      :disabled="disabled || refreshing"
      @update:model-value="emit('update:bindIp', String($event))"
    />
    <span
      v-if="failed"
      role="status"
      class="workspace-sidebar-pref-hint"
    >{{
      t("sidebar.network.failed")
    }}</span>
  </div>
</template>
