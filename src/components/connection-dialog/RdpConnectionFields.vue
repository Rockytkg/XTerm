<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import PasswordCredentialFields from "./PasswordCredentialFields.vue";
import UiSelect from "../UiSelect.vue";
import UiSwitch from "../UiSwitch.vue";

import type {
  ConnectionDialogForm,
  ConnectionFieldErrors,
} from "./connectionDialogModel.ts";
import type { Credential } from "../../services/credentials.ts";

const props = withDefaults(
  defineProps<{
    form: ConnectionDialogForm;
    errors: ConnectionFieldErrors;
    filteredCredentials?: readonly Credential[];
    selectedCredential?: Credential | null;
  }>(),
  {
    filteredCredentials: () => [],
    selectedCredential: null,
  },
);

const emit = defineEmits<{
  "auth-method-change": [method: string];
  "clear-field": [field: keyof ConnectionDialogForm];
  "credential-select": [credentialId: string];
  "normalize-port": [];
  "port-input": [];
  "update-field": [field: keyof ConnectionDialogForm, value: string | number | boolean];
}>();
const { t } = useI18n();

function updateField(field: keyof ConnectionDialogForm, value: string | number | boolean) {
  emit("update-field", field, value);
}

function inputText(event: Event) {
  return (event.currentTarget as HTMLInputElement).value;
}

function onNameInput(event: Event) {
  updateField("name", inputText(event));
  emit("clear-field", "name");
}

function onHostInput(event: Event) {
  updateField("host", inputText(event));
  emit("clear-field", "host");
}

function onPortInput(event: Event) {
  updateField("port", inputText(event));
  emit("port-input");
}

function onDomainInput(event: Event) {
  updateField("domain", inputText(event));
}

const scaleModeOptions = computed(() => [
  { label: t("connectionDialog.rdp.scaleModes.fit"), value: "fit" },
  { label: t("connectionDialog.rdp.scaleModes.none"), value: "none" },
  { label: t("connectionDialog.rdp.scaleModes.clip"), value: "clip" },
]);
</script>

<template>
  <div class="conn-field-group">
    <span class="conn-field-label">{{ t("connectionDialog.fields.name") }}</span>
    <input
      :value="props.form.name"
      data-autofocus
      class="ui-input ui-fill-inline"
      :class="errors.name ? 'conn-input-error' : ''"
      :placeholder="t('connectionDialog.fields.namePlaceholder')"
      @input="onNameInput"
    >
    <span
      v-if="errors.name"
      class="conn-field-error"
    >{{ errors.name }}</span>
  </div>

  <div class="conn-host-row">
    <div class="conn-field-group conn-host-col">
      <span class="conn-field-label">{{ t("connectionDialog.fields.host") }}</span>
      <input
        :value="props.form.host"
        class="ui-input ui-fill-inline"
        :class="errors.host ? 'conn-input-error' : ''"
        placeholder="server.example.com"
        @input="onHostInput"
      >
      <span
        v-if="errors.host"
        class="conn-field-error"
      >{{ errors.host }}</span>
    </div>
    <div class="conn-field-group conn-port-col">
      <span class="conn-field-label">{{ t("connectionDialog.fields.port") }}</span>
      <input
        :value="props.form.port"
        inputmode="numeric"
        pattern="[0-9]*"
        class="ui-input ui-input-port ui-fill-inline"
        :class="errors.port ? 'conn-input-error' : ''"
        placeholder="3389"
        @blur="emit('normalize-port')"
        @input="onPortInput"
      >
      <span
        v-if="errors.port"
        class="conn-field-error"
      >{{ errors.port }}</span>
    </div>
  </div>

  <PasswordCredentialFields
    :form="props.form"
    :errors="errors"
    :filtered-credentials="filteredCredentials"
    :selected-credential="selectedCredential"
    @auth-method-change="emit('auth-method-change', $event)"
    @clear-field="emit('clear-field', $event)"
    @credential-select="emit('credential-select', $event)"
    @update-field="updateField"
  />

  <div class="conn-auth-line-grid">
    <div class="conn-field-group">
      <span class="conn-field-label">{{ t("connectionDialog.rdp.domain") }}</span>
      <span class="conn-field-hint">{{ t("connectionDialog.rdp.domainHint") }}</span>
      <input
        :value="props.form.domain"
        class="ui-input ui-fill-inline"
        placeholder="WORKGROUP"
        @input="onDomainInput"
      >
    </div>

    <div class="conn-field-group">
      <span class="conn-field-label">{{ t("connectionDialog.rdp.scaleMode") }}</span>
      <span class="conn-field-hint">{{ t("connectionDialog.rdp.scaleModeHint") }}</span>
      <UiSelect
        :model-value="props.form.scaleMode"
        :options="scaleModeOptions"
        @update:model-value="updateField('scaleMode', $event)"
      />
    </div>
  </div>

  <div class="conn-toggle-row">
    <div>
      <span class="conn-field-label">{{ t("connectionDialog.rdp.clipboardSync") }}</span>
      <span class="conn-field-hint">{{ t("connectionDialog.rdp.clipboardSyncHint") }}</span>
    </div>
    <UiSwitch
      :model-value="props.form.clipboardSync"
      @update:model-value="updateField('clipboardSync', $event)"
    />
  </div>

  <div class="conn-toggle-row">
    <div>
      <span class="conn-field-label">{{ t("connectionDialog.rdp.resizeSession") }}</span>
      <span class="conn-field-hint">{{ t("connectionDialog.rdp.resizeSessionHint") }}</span>
    </div>
    <UiSwitch
      :model-value="props.form.resizeSession"
      @update:model-value="updateField('resizeSession', $event)"
    />
  </div>
</template>
