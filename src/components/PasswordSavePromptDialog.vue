<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { FileKey, LockKeyhole, Save, X } from "@lucide/vue";
import AuthPromptDialogShell from "./AuthPromptDialogShell.vue";
import UiSwitch from "./UiSwitch.vue";
import { appFieldNames, NO_NATIVE_AUTOCOMPLETE } from "../utils/autocomplete.ts";

const props = withDefaults(
  defineProps<{
    prompt: { name?: string; credType?: string };
    busy?: boolean;
  }>(),
  { busy: false },
);
const emit = defineEmits<{
  save: [name: string];
  keepLocal: [dontAskAgain: boolean];
}>();
const { t } = useI18n();

// 密钥变体：材料来自刚验证的临时输入（连接上没有可保留的密钥），
// 标题、描述与次要按钮都按"不保存即丢弃"的语义呈现。
const isKeyPrompt = computed(() => props.prompt.credType === "key");

// 凭证名称默认取连接名称，保存前允许修改；留空提交时由后端流程回退到该默认名。
const credentialName = ref("");
// "不再询问"只在选择"仅保留在此连接"时生效：不勾选则下次连接成功仍会询问。
const dontAskAgain = ref(false);

watch(
  () => props.prompt,
  (prompt) => {
    credentialName.value = prompt.name || "";
    dontAskAgain.value = false;
  },
  { immediate: true },
);

function submit() {
  if (props.busy) return;
  emit("save", credentialName.value.trim());
}
</script>

<template>
  <AuthPromptDialogShell
    as-form
    :title="t(isKeyPrompt ? 'passwordSavePrompt.titleKey' : 'passwordSavePrompt.title')"
    :description="
      t(isKeyPrompt ? 'passwordSavePrompt.descriptionKey' : 'passwordSavePrompt.description')
    "
    :icon="isKeyPrompt ? FileKey : LockKeyhole"
    icon-class="ssh-credential-dialog-icon"
    :autocomplete="NO_NATIVE_AUTOCOMPLETE"
    @submit="submit"
  >
    <div class="auth-dialog-body">
      <div class="auth-dialog-fields">
        <label>
          <span class="conn-field-label">{{ t("credentials.fields.name") }}</span>
          <input
            v-model="credentialName"
            class="ui-input ui-fill-inline"
            :name="appFieldNames.credentialName"
            :autocomplete="NO_NATIVE_AUTOCOMPLETE"
            :placeholder="t('credentials.fields.namePlaceholder')"
            :disabled="busy"
          >
        </label>
        <div class="conn-toggle-row auth-dialog-preference">
          <div>
            <span class="conn-field-label">{{ t("passwordSavePrompt.dontAskAgain") }}</span>
            <span class="conn-field-hint">{{ t("passwordSavePrompt.dontAskAgainHint") }}</span>
          </div>
          <UiSwitch
            v-model="dontAskAgain"
            :aria-label="t('passwordSavePrompt.dontAskAgain')"
            :disabled="busy"
          />
        </div>
      </div>
    </div>

    <template #footer>
      <button
        type="button"
        class="ui-button-secondary"
        :disabled="busy"
        @click="emit('keepLocal', dontAskAgain)"
      >
        <X
          :size="14"
          stroke-width="1.9"
        />
        {{ t(isKeyPrompt ? "passwordSavePrompt.keepLocalKey" : "passwordSavePrompt.keepLocal") }}
      </button>
      <button
        type="submit"
        class="ui-button-primary auth-dialog-primary"
        :disabled="busy"
      >
        <Save
          :size="14"
          stroke-width="1.9"
        />
        {{ t("passwordSavePrompt.save") }}
      </button>
    </template>
  </AuthPromptDialogShell>
</template>
