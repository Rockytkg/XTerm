<script setup lang="ts">
import { ToggleGroupItem, ToggleGroupRoot } from "reka-ui";
import { KeyRound, Lock, ShieldCheck } from "@lucide/vue";
import { useI18n } from "vue-i18n";

// 认证方式分段选项：可选的“已保存凭证”项，后接给定的内联方式（`password` / `key`）。
withDefaults(
  defineProps<{
    modelValue: string;
    showSaved?: boolean;
    methods?: readonly string[];
  }>(),
  {
    showSaved: false,
    methods: () => ["password"],
  },
);
const emit = defineEmits<{
  select: [method: string];
}>();
const { t } = useI18n();

function onSelect(value: unknown) {
  if (typeof value === "string" && value) emit("select", value);
}
</script>

<template>
  <ToggleGroupRoot
    :model-value="modelValue"
    type="single"
    class="conn-seg-tabs"
    @update:model-value="onSelect"
  >
    <ToggleGroupItem
      v-if="showSaved"
      value="saved"
      class="conn-seg-tab"
    >
      <ShieldCheck
        :size="11"
        stroke-width="2"
      />
      {{ t("connectionDialog.authMethods.savedCredential") }}
    </ToggleGroupItem>
    <ToggleGroupItem
      v-for="method in methods"
      :key="method"
      :value="method"
      class="conn-seg-tab"
    >
      <Lock
        v-if="method === 'password'"
        :size="11"
        stroke-width="2"
      />
      <KeyRound
        v-else
        :size="11"
        stroke-width="2"
      />
      {{ t(`connectionDialog.authMethods.${method}`) }}
    </ToggleGroupItem>
  </ToggleGroupRoot>
</template>
