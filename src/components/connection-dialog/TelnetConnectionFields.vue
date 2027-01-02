<script setup lang="ts">
import { useI18n } from "vue-i18n";
import PasswordCredentialFields from "./PasswordCredentialFields.vue";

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
        placeholder="23"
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
</template>
