<script setup>
import AppTooltip from "./AppTooltip.vue";
import { DialogContent } from "./ModalContent.js";
import ModalPortal from "./ModalPortal.vue";
import { computed, reactive, ref, watch } from "vue";
// Per-view import: this component renders independently from other consumers of this stylesheet.
import "../styles/settings-tab-switcher.scss";
import {
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
  ToggleGroupItem,
  ToggleGroupRoot,
} from "reka-ui";
import { Clock3, KeyRound, LockKeyhole, Save, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import ConfirmDialog from "./ConfirmDialog.vue";
import { usePrivateKeyPicker } from "../composables/usePrivateKeyPicker";
import { appFieldNames, NO_NATIVE_AUTOCOMPLETE } from "../utils/autocomplete";
import { CREDENTIAL_TYPE_CHANGE_ACTION } from "../utils/credentialTypeChange";
import { createLogger } from "../utils/logger";

const logger = createLogger("frontend.ssh_credential_prompt.dialog");

const props = defineProps({
  prompt: { type: Object, required: true },
  busy: { type: Boolean, default: false },
});
const emit = defineEmits(["cancel", "submit"]);
const { t } = useI18n();

const form = reactive({
  authMethod: "password",
  username: "",
  password: "",
  privateKey: "",
  passphrase: "",
  credentialPersistence: "temporary",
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
const persistenceOptions = computed(() => {
  if (!saveAllowed.value) return [];
  const options = [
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
const authMethodModel = computed({
  get: () => form.authMethod,
  set: (method) => {
    if (!method || props.busy || form.authMethod === method) return;
    form.authMethod = method;
    error.value = "";
  },
});
const credentialPersistenceModel = computed({
  get: () => form.credentialPersistence,
  set: (value) => {
    if (!value || props.busy) return;
    form.credentialPersistence = value;
  },
});

watch(
  () => props.prompt,
  (prompt) => {
    const connection = prompt?.connection || {};
    form.authMethod = supportsKeyAuth.value ? connection.authMethod || "password" : "password";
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
    const key = await pickPrivateKeyFile(t("credentials.fields.choosePrivateKeyTitle"));
    if (key && props.prompt === prompt && form.authMethod === "key") {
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

function submitWithPersistence(credentialPersistence) {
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

function confirmTypeChange(action) {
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

function typeChangeUsageNames(usages) {
  return usages
    .map((usage) => usage.connectionName || usage.connectionId)
    .filter(Boolean)
    .join(", ");
}
</script>

<template>
  <DialogRoot :open="!typeChangeConfirm">
    <ModalPortal>
      <DialogOverlay class="dialog-overlay auth-dialog-overlay" />
      <DialogContent
        class="dialog-content auth-dialog ssh-credential-dialog"
        @escape-key-down.prevent
        @pointer-down-outside.prevent
        @interact-outside.prevent
      >
        <header class="auth-dialog-header">
          <div
            class="auth-dialog-icon ssh-credential-dialog-icon"
            aria-hidden="true"
          >
            <LockKeyhole
              :size="22"
              stroke-width="1.8"
            />
          </div>
          <div>
            <DialogTitle class="auth-dialog-title">
              {{
                prompt.reason === "missing"
                  ? t("sshCredentialPrompt.missingTitle", { protocol: protocolLabel })
                  : t("sshCredentialPrompt.rejectedTitle", { protocol: protocolLabel })
              }}
            </DialogTitle>
            <DialogDescription class="auth-dialog-desc">
              {{
                prompt.reason === "missing"
                  ? t("sshCredentialPrompt.missingDescription", {
                    protocol: protocolLabel,
                    target,
                  })
                  : t("sshCredentialPrompt.rejectedDescription", {
                    protocol: protocolLabel,
                    target,
                  })
              }}
            </DialogDescription>
          </div>
        </header>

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
              v-model="authMethodModel"
              type="single"
              class="conn-seg-tabs ssh-credential-methods"
              :aria-label="t('connectionDialog.fields.authMethod')"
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
                v-model="credentialPersistenceModel"
                type="single"
                class="settings-tab-switcher ssh-credential-persistence-switch"
                :aria-label="t('sshCredentialPrompt.persistence.label')"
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

        <footer class="auth-dialog-actions">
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
        </footer>
      </DialogContent>
    </ModalPortal>
  </DialogRoot>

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
    @update:open="
      (open) => {
        if (!open) confirmTypeChange(CREDENTIAL_TYPE_CHANGE_ACTION.CANCEL);
      }
    "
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
