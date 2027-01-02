<script setup lang="ts">
import AppTooltip from "./AppTooltip.vue";
import AuthPromptDialogShell from "./AuthPromptDialogShell.vue";
import { computed, reactive, ref, watch } from "vue";
// 本组件独立渲染，需单独引入该样式。
import "../styles/settings-tab-switcher.scss";
import { ToggleGroupItem, ToggleGroupRoot } from "reka-ui";
import { Clock3, KeyRound, LockKeyhole, Save, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import ConfirmDialog from "./ConfirmDialog.vue";
import { usePrivateKeyPicker } from "../composables/usePrivateKeyPicker.ts";
import { appFieldNames, NO_NATIVE_AUTOCOMPLETE } from "../utils/autocomplete.ts";
import { CREDENTIAL_TYPE_CHANGE_ACTION } from "../utils/credentialTypeChange.ts";
import { createLogger } from "../utils/logger.ts";

type AuthMethod = "password" | "key";
type CredentialPersistence = "temporary" | "updateExisting" | "createNew";

interface CredentialUsage {
  connectionId: string;
  connectionName?: string;
  relation?: string;
  protocol?: string;
}

interface SshCredentialSubmitInput {
  authMethod: string;
  username?: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  credentialPersistence?: string;
  [key: string]: unknown;
}

interface SshCredentialPrompt {
  connection?: {
    protocol?: string;
    user?: string;
    host?: string;
    port?: string | number;
    index?: number;
    invalidKey?: boolean;
    authMethod?: string;
  };
  usernameRequired?: boolean;
  saveAllowed?: boolean;
  canUpdateCredential?: boolean;
  reason?: string;
  typeChangeConfirm?: { affectedUsages: CredentialUsage[] } | null;
  pendingInput?: SshCredentialSubmitInput | null;
}

const logger = createLogger("frontend.ssh_credential_prompt.dialog");

const props = withDefaults(
  defineProps<{
    prompt: SshCredentialPrompt;
    busy?: boolean;
  }>(),
  { busy: false },
);
const emit = defineEmits<{
  cancel: [];
  submit: [input: SshCredentialSubmitInput];
}>();
const { t } = useI18n();

const form = reactive({
  authMethod: "password" as AuthMethod,
  username: "",
  password: "",
  privateKey: "",
  passphrase: "",
  credentialPersistence: "temporary" as CredentialPersistence,
});
const error = ref("");
const { pickerOpen: pickerBusy, pickPrivateKey: pickPrivateKeyFile } = usePrivateKeyPicker({
  cooldownMs: 250,
});

const protocol = computed(() => props.prompt.connection?.protocol || "ssh");
const protocolLabel = computed(() => protocol.value.toUpperCase());
const supportsKeyAuth = computed(() => protocol.value === "ssh");
const showUsername = computed(() => props.prompt.usernameRequired !== false);
const target = computed(() => {
  const connection = props.prompt.connection || {};
  const user = form.username.trim() || connection.user || "user";
  const host = connection.host || "host";
  const port = connection.port || "";
  const endpoint = port ? `${host}:${port}` : host;
  if (connection.index)
    return [
      t("connectionDialog.fields.jumpHop", connection),
      user + "@" + endpoint,
      connection.invalidKey ? t("hostKeyPrompt.invalidKey") : "",
    ]
      .filter(Boolean)
      .join(" · ");
  return protocol.value === "vnc" && !showUsername.value ? endpoint : `${user}@${endpoint}`;
});
const saveAllowed = computed(() => props.prompt.saveAllowed !== false);
const persistenceOptions = computed<Array<{ label: string; value: CredentialPersistence }>>(() => {
  if (!saveAllowed.value) return [];
  const options: Array<{ label: string; value: CredentialPersistence }> = [
    {
      label: t("sshCredentialPrompt.persistence.temporary"),
      value: "temporary",
    },
  ];
  if (props.prompt.canUpdateCredential) {
    options.push({
      label: t("sshCredentialPrompt.persistence.updateExisting"),
      value: "updateExisting",
    });
  }
  options.push({
    label:
      props.prompt.reason === "missing"
        ? t("sshCredentialPrompt.persistence.saveAndLink")
        : t("sshCredentialPrompt.persistence.createNew"),
    value: "createNew",
  });
  return options;
});
const willPersist = computed(() => saveAllowed.value && form.credentialPersistence !== "temporary");
const typeChangeConfirm = computed(() => props.prompt.typeChangeConfirm || null);
const authMethodModel = computed(() => form.authMethod);
function setAuthMethod(method: unknown) {
  if (
    (method !== "password" && method !== "key") ||
    props.busy ||
    form.authMethod === method
  )
    return;
  form.authMethod = method;
  error.value = "";
}
const credentialPersistenceModel = computed(() => form.credentialPersistence);
function setCredentialPersistence(value: unknown) {
  if (
    (value !== "temporary" && value !== "updateExisting" && value !== "createNew") ||
    props.busy
  )
    return;
  form.credentialPersistence = value;
}

watch(
  () => props.prompt,
  (prompt) => {
    const connection = prompt.connection || {};
    form.authMethod = supportsKeyAuth.value && connection.authMethod === "key" ? "key" : "password";
    form.username = connection.user || "";
    form.password = "";
    form.privateKey = "";
    form.passphrase = "";
    form.credentialPersistence = "temporary";
    error.value = "";
  },
  { immediate: true },
);

async function pickPrivateKey() {
  if (pickerBusy.value || props.busy) return;
  const prompt = props.prompt;
  try {
    const key: unknown = await pickPrivateKeyFile(t("credentials.fields.choosePrivateKeyTitle"));
    if (typeof key === "string" && key && props.prompt === prompt && form.authMethod === "key") {
      form.privateKey = key;
      error.value = "";
    }
  } catch (pickError) {
    if (props.prompt !== prompt || form.authMethod !== "key") return;
    logger.warn("ssh_credential_prompt.private_key.pick_failed", pickError);
    error.value = String(pickError);
  }
}

function submit() {
  submitWithPersistence(form.credentialPersistence);
}

function submitWithPersistence(credentialPersistence: string) {
  const username = form.username.trim();
  if (showUsername.value && !username) {
    error.value = t("sshCredentialPrompt.validation.usernameRequired", {
      protocol: protocolLabel.value,
    });
    return;
  }
  if (form.authMethod === "key" && !form.privateKey.trim()) {
    error.value = t("sshCredentialPrompt.validation.privateKeyRequired");
    return;
  }
  error.value = "";
  emit("submit", {
    authMethod: form.authMethod,
    username,
    password: form.authMethod === "password" ? form.password : "",
    privateKey: form.authMethod === "key" ? form.privateKey : "",
    passphrase: form.authMethod === "key" ? form.passphrase : "",
    credentialPersistence: saveAllowed.value ? credentialPersistence : "temporary",
  });
}

function confirmTypeChange(action: string) {
  const pending = props.prompt.pendingInput;
  if (!pending || action === CREDENTIAL_TYPE_CHANGE_ACTION.CANCEL) {
    emit("cancel");
    return;
  }
  emit("submit", {
    ...pending,
    credentialPersistence: action,
    typeChangeAction: action,
  });
}

function onTypeChangeOpenChange(open: boolean) {
  if (!open) confirmTypeChange(CREDENTIAL_TYPE_CHANGE_ACTION.CANCEL);
}

function typeChangeUsageNames(usages: CredentialUsage[]) {
  return usages
    .map((usage) => usage.connectionName || usage.connectionId)
    .filter(Boolean)
    .join(", ");
}
</script>

<template>
  <AuthPromptDialogShell
    :open="!typeChangeConfirm"
    content-class="ssh-credential-dialog"
    icon-class="ssh-credential-dialog-icon"
    :icon="LockKeyhole"
    :title="
      prompt.reason === 'missing'
        ? t('sshCredentialPrompt.missingTitle', { protocol: protocolLabel })
        : t('sshCredentialPrompt.rejectedTitle', { protocol: protocolLabel })
    "
    :description="
      prompt.reason === 'missing'
        ? t('sshCredentialPrompt.missingDescription', {
          protocol: protocolLabel,
          target,
        })
        : t('sshCredentialPrompt.rejectedDescription', {
          protocol: protocolLabel,
          target,
        })
    "
  >
    <div class="auth-dialog-body">
      <form
        class="auth-dialog-fields"
        :autocomplete="NO_NATIVE_AUTOCOMPLETE"
        @submit.prevent="submit"
      >
        <div
          v-if="showUsername || form.authMethod === 'key'"
          class="ssh-credential-inline-row"
          :class="form.authMethod === 'key' ? 'ssh-credential-inline-row-two' : ''"
        >
          <label v-if="showUsername">
            <span class="conn-field-label">{{ t("credentials.fields.username") }}</span>
            <input
              v-model="form.username"
              class="ui-input ui-fill-inline"
              :name="appFieldNames.user"
              :autocomplete="NO_NATIVE_AUTOCOMPLETE"
              :placeholder="t('credentials.fields.usernamePlaceholder')"
              :disabled="busy"
            >
          </label>
          <label v-if="form.authMethod === 'key'">
            <span class="conn-field-label">{{ t("credentials.fields.passphrase") }}</span>
            <input
              v-model="form.passphrase"
              class="ui-input ui-fill-inline"
              type="password"
              :name="appFieldNames.keyPassphrase"
              :autocomplete="NO_NATIVE_AUTOCOMPLETE"
              :placeholder="t('credentials.fields.passphrasePlaceholder')"
              :disabled="busy"
            >
          </label>
        </div>

        <ToggleGroupRoot
          v-if="supportsKeyAuth"
          :model-value="authMethodModel"
          type="single"
          class="conn-seg-tabs ssh-credential-methods"
          :aria-label="t('connectionDialog.fields.authMethod')"
          @update:model-value="setAuthMethod"
        >
          <ToggleGroupItem
            value="password"
            class="conn-seg-tab"
            :disabled="busy"
          >
            <LockKeyhole
              :size="11"
              stroke-width="2"
            />
            {{ t("connectionDialog.authMethods.password") }}
          </ToggleGroupItem>
          <ToggleGroupItem
            value="key"
            class="conn-seg-tab"
            :disabled="busy"
          >
            <KeyRound
              :size="11"
              stroke-width="2"
            />
            {{ t("connectionDialog.authMethods.key") }}
          </ToggleGroupItem>
        </ToggleGroupRoot>

        <label v-if="form.authMethod === 'password'">
          <span class="conn-field-label">{{ t("credentials.fields.password") }}</span>
          <input
            v-model="form.password"
            class="ui-input ui-fill-inline"
            type="password"
            :name="appFieldNames.password"
            :autocomplete="NO_NATIVE_AUTOCOMPLETE"
            :placeholder="t('credentials.fields.passwordPlaceholder')"
            :disabled="busy"
          >
        </label>

        <template v-else>
          <label>
            <span class="conn-field-label">{{ t("credentials.fields.privateKey") }}</span>
            <textarea
              v-model="form.privateKey"
              rows="4"
              class="ui-input ui-fill-inline"
              :name="appFieldNames.privateKey"
              :autocomplete="NO_NATIVE_AUTOCOMPLETE"
              :placeholder="t('credentials.fields.privateKeyPlaceholder')"
              :disabled="busy"
            />
          </label>
          <button
            type="button"
            class="ui-button-secondary ssh-credential-file"
            :disabled="busy || pickerBusy"
            @click="pickPrivateKey"
          >
            <KeyRound
              :size="14"
              stroke-width="1.9"
            />
            {{ t("credentials.fields.readPrivateKeyFile") }}
          </button>
        </template>

        <div
          v-if="persistenceOptions.length"
          class="ssh-credential-persistence"
        >
          <span class="conn-field-label">{{ t("sshCredentialPrompt.persistence.label") }}</span>
          <ToggleGroupRoot
            :model-value="credentialPersistenceModel"
            type="single"
            class="settings-tab-switcher ssh-credential-persistence-switch"
            :aria-label="t('sshCredentialPrompt.persistence.label')"
            @update:model-value="setCredentialPersistence"
          >
            <ToggleGroupItem
              v-for="option in persistenceOptions"
              :key="option.value"
              :value="option.value"
              class="settings-tab-option ssh-credential-persistence-option"
              :disabled="busy"
            >
              {{ option.label }}
            </ToggleGroupItem>
          </ToggleGroupRoot>
        </div>

        <p
          v-if="error"
          class="ssh-credential-error"
        >
          {{ error }}
        </p>
      </form>
    </div>

    <template #footer>
      <button
        type="button"
        class="ui-button-secondary"
        :disabled="busy"
        @click="emit('cancel')"
      >
        <X
          :size="14"
          stroke-width="1.9"
        />
        {{ t("sshCredentialPrompt.cancel") }}
      </button>
      <button
        type="button"
        class="ui-button-primary auth-dialog-primary"
        :disabled="busy"
        @click="submit"
      >
        <Save
          v-if="willPersist"
          :size="14"
          stroke-width="1.9"
        />
        <Clock3
          v-else
          :size="14"
          stroke-width="1.9"
        />
        {{
          willPersist
            ? t(
              form.credentialPersistence === "updateExisting"
                ? "sshCredentialPrompt.updateConnect"
                : "sshCredentialPrompt.saveConnect",
            )
            : t("sshCredentialPrompt.connectOnce")
        }}
      </button>
    </template>
  </AuthPromptDialogShell>

  <ConfirmDialog
    :open="!!typeChangeConfirm"
    tone="warning"
    :title="t('credentials.typeChangeConfirm.title')"
    :description="
      t('credentials.typeChangeConfirm.description', {
        count: typeChangeConfirm?.affectedUsages.length || 0,
        names: typeChangeUsageNames(typeChangeConfirm?.affectedUsages || []),
      })
    "
    :confirm-text="t('credentials.typeChangeConfirm.updateExisting')"
    :secondary-text="t('credentials.typeChangeConfirm.createNew')"
    :cancel-text="t('credentials.typeChangeConfirm.cancel')"
    @update:open="onTypeChangeOpenChange"
    @confirm="confirmTypeChange(CREDENTIAL_TYPE_CHANGE_ACTION.UPDATE_EXISTING)"
    @secondary="confirmTypeChange(CREDENTIAL_TYPE_CHANGE_ACTION.CREATE_NEW)"
  >
    <div
      v-if="typeChangeConfirm?.affectedUsages.length"
      class="relationship-delete-usage-list"
    >
      <span
        v-for="usage in typeChangeConfirm.affectedUsages"
        :key="`${usage.connectionId}:${usage.relation}`"
        class="relationship-delete-usage-item"
      >
        <AppTooltip
          overflow-only
          :content="usage.connectionName || usage.connectionId"
          side="top"
        >
          <span class="relationship-delete-usage-name">
            {{ usage.connectionName || usage.connectionId }}
          </span>
        </AppTooltip>
        <span class="relationship-delete-usage-relation">
          {{ usage.protocol }}
        </span>
      </span>
    </div>
  </ConfirmDialog>
</template>
