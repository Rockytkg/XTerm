<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { ShieldCheck, ShieldQuestion } from "@lucide/vue";
import AuthPromptDialogShell from "./AuthPromptDialogShell.vue";

interface HostKeyPrompt {
  algorithm: string;
  fingerprint: string;
  host: string;
  port: string | number;
}

const props = defineProps<{
  prompt: HostKeyPrompt;
  title?: string;
  description?: string;
  algorithmLabel?: string;
  fingerprintLabel?: string;
  cancelLabel?: string;
  onceLabel?: string;
  saveLabel?: string;
}>();

const emit = defineEmits<{
  answer: [mode: "cancel" | "once" | "save"];
}>();

const { t } = useI18n();
const resolvedTitle = computed(() => props.title ?? t("hostKeyPrompt.title"));
const resolvedDescription = computed(
  () =>
    props.description ??
    t("hostKeyPrompt.description", { host: props.prompt.host, port: props.prompt.port }),
);
const resolvedAlgorithmLabel = computed(
  () => props.algorithmLabel ?? t("hostKeyPrompt.algorithm"),
);
const resolvedFingerprintLabel = computed(
  () => props.fingerprintLabel ?? t("hostKeyPrompt.fingerprint"),
);
const resolvedCancelLabel = computed(() => props.cancelLabel ?? t("hostKeyPrompt.cancel"));
const resolvedOnceLabel = computed(() => props.onceLabel ?? t("hostKeyPrompt.once"));
const resolvedSaveLabel = computed(() => props.saveLabel ?? t("hostKeyPrompt.save"));
</script>

<template>
  <AuthPromptDialogShell
    :title="resolvedTitle"
    :description="resolvedDescription"
    :icon="ShieldQuestion"
  >
    <dl class="auth-dialog-body host-key-details">
      <div>
        <dt>{{ resolvedAlgorithmLabel }}</dt>
        <dd>{{ prompt.algorithm }}</dd>
      </div>
      <div>
        <dt>{{ resolvedFingerprintLabel }}</dt>
        <dd
          class="host-key-fingerprint"
          dir="ltr"
        >
          {{ prompt.fingerprint }}
        </dd>
      </div>
    </dl>
    <template #footer>
      <button
        type="button"
        class="ui-button-secondary"
        @click="emit('answer', 'cancel')"
      >
        {{ resolvedCancelLabel }}
      </button>
      <button
        type="button"
        class="ui-button-secondary"
        @click="emit('answer', 'once')"
      >
        {{ resolvedOnceLabel }}
      </button>
      <button
        type="button"
        class="ui-button-primary auth-dialog-primary"
        @click="emit('answer', 'save')"
      >
        <ShieldCheck
          :size="14"
          stroke-width="1.9"
        />
        {{ resolvedSaveLabel }}
      </button>
    </template>
  </AuthPromptDialogShell>
</template>
