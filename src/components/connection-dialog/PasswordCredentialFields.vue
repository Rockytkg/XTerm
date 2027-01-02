<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import UiSelect from "../UiSelect.vue";
import CredentialModeTabs from "./CredentialModeTabs.vue";
import { toCredentialOptions } from "./connectionDialogModel.ts";
import type {
  ConnectionDialogForm,
  ConnectionFieldErrors,
  PasswordCredentialForm,
} from "./connectionDialogModel.ts";
import type { Credential } from "../../services/credentials.ts";
import { appFieldNames, NO_NATIVE_AUTOCOMPLETE } from "../../utils/autocomplete.ts";

const props = withDefaults(
  defineProps<{
    form: PasswordCredentialForm;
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
  "update-field": [field: keyof ConnectionDialogForm, value: string];
}>();

const { t } = useI18n();
const hasFilteredCredentials = computed(() => props.filteredCredentials.length > 0);
// Telnet/串口仅支持内联密码；只有可选已保存凭证或仍引用已保存凭证时才显示切换标签。
const showAuthMethodTabs = computed(
  () => hasFilteredCredentials.value || Boolean(props.form.savedCredentialId),
);
const credentialMode = computed(() =>
  props.form.savedCredentialId ? "saved" : "password",
);
const selectedSavedCredentialMissing = computed(
  () =>
    credentialMode.value === "saved" && props.form.savedCredentialId && !props.selectedCredential,
);
const credentialOptions = computed(() => toCredentialOptions(props.filteredCredentials, t));

function updateField(field: keyof ConnectionDialogForm, value: string) {
  emit("update-field", field, value);
}

function selectCredentialMode(mode: string) {
  if (!mode) return;
  if (mode === "saved") {
    updateField("password", "");
    const credentialId = props.filteredCredentials[0]?.id;
    if (credentialId) emit("credential-select", credentialId);
    return;
  }
  emit("auth-method-change", "password");
}

function onCredentialSelect(value: string | number) {
  emit("credential-select", String(value));
}

function onUserInput(event: Event) {
  updateField("user", (event.currentTarget as HTMLInputElement).value);
  emit("clear-field", "user");
}

function onPasswordInput(event: Event) {
  updateField("password", (event.currentTarget as HTMLInputElement).value);
  emit("clear-field", "savedCredentialId");
}
</script>

<template>
  <div
    v-if="showAuthMethodTabs"
    class="conn-field-group"
  >
    <span class="conn-field-label">{{ t("connectionDialog.fields.authMethod") }}</span>
    <CredentialModeTabs
      :model-value="credentialMode"
      :show-saved="hasFilteredCredentials"
      @select="selectCredentialMode"
    />
  </div>

  <div class="conn-auth-line-grid">
    <div class="conn-field-group">
      <span class="conn-field-label">{{ t("connectionDialog.fields.user") }}</span>
      <input
        :value="props.form.user"
        :name="appFieldNames.user"
        class="ui-input ui-fill-inline"
        :class="errors.user ? 'conn-input-error' : ''"
        :placeholder="t('credentials.fields.usernamePlaceholder')"
        :autocomplete="NO_NATIVE_AUTOCOMPLETE"
        @input="onUserInput"
      >
      <span
        v-if="errors.user"
        class="conn-field-error"
      >{{ errors.user }}</span>
    </div>

    <div
      v-if="credentialMode === 'saved'"
      class="conn-field-group"
    >
      <span class="conn-field-label">{{ t("connectionDialog.fields.savedCredential") }}</span>
      <UiSelect
        v-if="filteredCredentials.length"
        :model-value="form.savedCredentialId"
        class="ui-fill-inline"
        :options="credentialOptions"
        :invalid="Boolean(errors.savedCredentialId)"
        @update:model-value="onCredentialSelect"
        @change="emit('clear-field', 'savedCredentialId')"
      />
      <div
        v-else
        class="conn-saved-empty"
      >
        {{ t("connectionDialog.noPasswordCredentials") }}
      </div>
      <span
        v-if="errors.savedCredentialId"
        class="conn-field-error"
      >{{
        errors.savedCredentialId
      }}</span>
      <span
        v-else-if="selectedSavedCredentialMissing"
        class="conn-field-error"
      >{{
        t("connectionDialog.validation.credentialNotFound")
      }}</span>
    </div>

    <div
      v-else
      class="conn-field-group"
    >
      <span class="conn-field-label">{{ t("connectionDialog.fields.password") }}</span>
      <input
        :value="props.form.password"
        type="password"
        :name="appFieldNames.password"
        class="ui-input ui-fill-inline"
        :class="errors.savedCredentialId ? 'conn-input-error' : ''"
        :placeholder="t('credentials.fields.passwordPlaceholder')"
        :autocomplete="NO_NATIVE_AUTOCOMPLETE"
        @input="onPasswordInput"
      >
    </div>
  </div>
</template>
