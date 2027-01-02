<script setup lang="ts">
import { DialogContent } from "../components/ModalContent.ts";
import ModalPortal from "../components/ModalPortal.vue";
import { ref, computed, defineAsyncComponent, onBeforeUnmount, onMounted, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import {
  DialogClose,
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
  ToggleGroupItem,
  ToggleGroupRoot,
} from "reka-ui";
import {
  CirclePlus,
  FileKey,
  GitBranch,
  Grid2X2,
  KeyRound,
  Lock,
  Pencil,
  ShieldCheck,
  SquarePen,
  Trash2,
  X,
} from "@lucide/vue";
import "../styles/connection-dialog.scss";
// 本组件独立渲染，需单独引入该样式。
import "../styles/settings-tab-switcher.scss";
import "../styles/views-relationship.scss";
import AppTooltip from "../components/AppTooltip.vue";
import ConfirmDialog from "../components/ConfirmDialog.vue";
import { appFieldNames, NO_NATIVE_AUTOCOMPLETE } from "../utils/autocomplete.ts";
import {
  deleteUnusedCredentials,
  reorderCredentials,
} from "../services/credentials.ts";
import type { Credential, CredentialUsage } from "../services/credentials.ts";
import { loadCredentialContext, loadCredentialRelations } from "../services/credentialContext.ts";
import { useAppPreferences } from "../composables/useAppPreferences.ts";
import { useCredentialEditor } from "../composables/useCredentialEditor.ts";
import { useDialogExitTeardown } from "../composables/useDialogExitTeardown.ts";
import {
  normalizeCredentialUsages,
  useCredentialDeleteFlow,
} from "../composables/useCredentialDeleteFlow.ts";
import { useSortableList } from "../composables/useSortableList.ts";
import { useToasts } from "../composables/useToasts.ts";
import { supportsSavedCredential } from "../utils/connectionProtocols.ts";
import {
  buildCredentialTypeChangeImpact,
  CREDENTIAL_TYPE_CHANGE_ACTION,
} from "../utils/credentialTypeChange.ts";
import { createLogger } from "../utils/logger.ts";
import { noop } from "../utils/noop.ts";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const { showToast } = useToasts();
const { preferences } = useAppPreferences();
const logger = createLogger("frontend.keys");

type CredentialItem = Credential & { name: string; credType: string };

interface CredentialConnection {
  id: string;
  name?: string;
  protocol?: string;
  savedCredentialId?: string | null;
  [key: string]: any;
}

type TypeChangeAction =
  (typeof CREDENTIAL_TYPE_CHANGE_ACTION)[keyof typeof CREDENTIAL_TYPE_CHANGE_ACTION];

type CredentialSaveRequest = NonNullable<ReturnType<typeof buildCredentialSaveRequest>>;

const CredentialGraphView = defineAsyncComponent(() => import("./CredentialGraphView.vue"));
const loading = ref(false);
const loadError = ref("");
const credentials = ref<CredentialItem[]>([]);
const connections = ref<CredentialConnection[]>([]);
const cleanupConfirmOpen = ref(false);
const isCleaning = ref(false);
const typeChangeConfirm = ref<{
  impact: ReturnType<typeof buildCredentialTypeChangeImpact>;
  request: CredentialSaveRequest;
} | null>(null);
const typeChangeDialogOpen = ref(false);
const credentialUsages = ref<CredentialUsage[]>([]);
const layoutModes: readonly string[] = Object.freeze(["graph", "cards"]);
const listRef = ref<HTMLDivElement | null>(null);
const { scheduleExitTeardown, cancelExitTeardown } = useDialogExitTeardown();

let unmounted = false;

const {
  addingType,
  buildCredentialSaveRequest,
  canSave,
  closeEditor,
  credentialDialogOpen,
  credentialDialogTitle,
  editingId,
  formError,
  keyForm,
  onCredentialDialogOpenChange,
  passwordForm,
  persistCredentialRequest,
  pickPrivateKeyFile,
  selectCredentialType,
  startAdd,
  startEdit,
} = useCredentialEditor({
  t,
  showToast,
});

onMounted(async () => {
  await loadCredentialState();
  if (unmounted) return;
  openCredentialEditorFromRoute();
});

const credentialLayoutMode = computed(() =>
  layoutModes.includes(preferences.credentialLayoutMode)
    ? preferences.credentialLayoutMode
    : "graph",
);
function setCredentialLayoutMode(value: unknown) {
  preferences.credentialLayoutMode =
    typeof value === "string" && layoutModes.includes(value) ? value : "graph";
}

const isGraphLayout = computed(() => credentialLayoutMode.value === "graph");

async function loadCredentialState() {
  loading.value = true;
  loadError.value = "";
  try {
    const context = await loadCredentialContext();
    credentials.value = context.credentials;
    credentialUsages.value = context.usages;
    connections.value = context.connections;
  } catch (error) {
    loadError.value = String(error);
  } finally {
    loading.value = false;
  }
}

function clearEditQuery() {
  if (!route.query.edit) return;
  const query = { ...route.query };
  delete query.edit;
  router.replace({ name: "keys", query }).catch(noop);
}

function openCredentialEditorFromRoute() {
  if (route.name !== "keys") return;
  const editId = String(route.query.edit || "");
  if (!editId) return;
  const credential = credentials.value.find((item) => item.id === editId);
  if (!credential) return;
  startEdit(credential);
  clearEditQuery();
}

function onCredentialDeleteOpenChange(value: boolean) {
  if (!value) cancelCredentialDelete();
}

async function addCredential() {
  const request = buildCredentialSaveRequest();
  if (!request) return;
  const impact = buildCredentialTypeChangeImpact({
    credential: request.credential,
    nextType: request.payload.credType,
    usages: credentialUsagesFor(request.credential?.id),
    connections: connections.value,
  });
  if (impact.needsConfirmation) {
    cancelExitTeardown();
    typeChangeConfirm.value = { impact, request };
    typeChangeDialogOpen.value = true;
    return;
  }
  await persistCredentialSave(request);
}

async function persistCredentialSave(request: CredentialSaveRequest) {
  const saved = await persistCredentialRequest(request);
  if (!saved) return;

  // 按返回 id upsert：编辑保持 id 稳定；新建若命中内容去重则返回既有
  // 凭证，本地列表不能因此出现重复条目。
  const index = credentials.value.findIndex((credential) => credential.id === saved.id);
  credentials.value =
    index >= 0
      ? credentials.value.map((credential, position) => (position === index ? saved : credential))
      : [...credentials.value, saved];
  await refreshCredentialUsages();
  closeEditor();
  showToast({ type: "success", title: t("notifications.credentialSaved") });
}

async function resolveTypeChangeConfirm(action: TypeChangeAction) {
  const pending = typeChangeConfirm.value;
  typeChangeDialogOpen.value = false;
  if (!pending) return;
  // 弹窗立即开始退出动画，impact 数据延迟清理：slot 里的受影响引用
  // 列表若在关闭瞬间清空，弹壳会在消失途中塌掉一节高度。
  scheduleExitTeardown(() => {
    typeChangeConfirm.value = null;
  });
  if (action === CREDENTIAL_TYPE_CHANGE_ACTION.CANCEL) return;
  await persistCredentialSave({
    ...pending.request,
    mode: action,
  });
}

async function refreshCredentialUsages() {
  try {
    const context = await loadCredentialRelations();
    credentialUsages.value = context.usages;
    connections.value = context.connections;
  } catch (error) {
    logger.warn("credential-usages.refresh.failed", error);
  }
}

function requestRemove(credential: { id: string; name?: string }) {
  logger.info("credential.remove.requested", credential?.id);
  formError.value = "";
  requestCredentialDelete(credential);
}

function requestCleanupUnused() {
  cleanupConfirmOpen.value = true;
  formError.value = "";
}

async function confirmCleanupUnused() {
  if (isCleaning.value) return;
  isCleaning.value = true;
  formError.value = "";
  try {
    const result = await deleteUnusedCredentials();
    const rawIds =
      result && typeof result === "object" && "deletedIds" in result
        ? (result as { deletedIds?: unknown }).deletedIds
        : undefined;
    const deletedIds: string[] = Array.isArray(rawIds)
      ? rawIds.filter((id): id is string => typeof id === "string")
      : [];
    if (deletedIds.length) {
      const deleted = new Set(deletedIds);
      credentials.value = credentials.value.filter((cred) => !deleted.has(cred.id));
    }
    await refreshCredentialUsages();
    cleanupConfirmOpen.value = false;
    showToast({
      type: "success",
      title: t("notifications.credentialCleanupSucceeded"),
      message: t("credentials.cleanup.deletedCount", { count: deletedIds.length }),
    });
  } catch (error) {
    const message = String(error);
    formError.value = message;
    showToast({
      type: "error",
      title: t("notifications.credentialCleanupFailed"),
      message,
    });
  } finally {
    isCleaning.value = false;
  }
}

const credentialUsageMap = computed(() => {
  const usageMap = new Map<string, CredentialUsage[]>();
  for (const usage of credentialUsages.value) {
    if (!usage?.credentialId) continue;
    const list = usageMap.get(usage.credentialId) || [];
    list.push(usage);
    usageMap.set(usage.credentialId, list);
  }
  return usageMap;
});
const usedCount = computed(
  () => credentials.value.filter((cred) => credentialUsageMap.value.has(cred.id)).length,
);
const unusedCount = computed(() => Math.max(0, credentials.value.length - usedCount.value));
const graphConnections = computed(() =>
  connections.value.filter((connection) => supportsSavedCredential(connection?.protocol || "ssh")),
);
const relationshipEdgeCount = computed(
  () => graphConnections.value.filter((connection) => connection.savedCredentialId).length,
);
function credentialUsagesFor(credentialId: string) {
  return credentialUsageMap.value.get(credentialId) || [];
}

// 预计算每个凭证的使用方列表，避免模板重复查 Map。
const credentialCards = computed(() =>
  credentials.value.map((credential) => ({
    ...credential,
    usages: credentialUsagesFor(credential.id),
  })),
);

function typeChangeUsageNames(usages: Array<{ connectionName?: string; connectionId?: string }>) {
  return usages
    .map((usage) => usage.connectionName || usage.connectionId)
    .filter(Boolean)
    .join(", ");
}

function credentialIds() {
  return credentials.value.map((credential) => credential.id);
}

const { dragging } = useSortableList({
  listRef,
  ids: credentialIds,
  draggable: ".cred-card",
  filter: ".cred-card-actions, .cred-card-actions *",
  delay: 170,
  delayOnTouchOnly: false,
  async onReorder(nextOrder: string[]) {
    const previousCredentials = [...credentials.value];
    const credentialById = new Map<string, CredentialItem>(
      credentials.value.map((credential) => [credential.id, credential]),
    );
    credentials.value = nextOrder
      .map((id) => credentialById.get(id))
      .filter((credential): credential is CredentialItem => credential !== undefined);
    try {
      await reorderCredentials(nextOrder);
      await loadCredentialState();
    } catch (error) {
      credentials.value = previousCredentials;
      throw error;
    }
  },
  onReorderError(error: unknown) {
    showToast({
      type: "error",
      title: t("notifications.credentialOrderSaveFailed"),
      message: String(error),
    });
  },
});

function getDeleteUsages(credentialId: string) {
  return normalizeCredentialUsages(credentialUsagesFor(credentialId), credentialId);
}

const {
  credentialDeleteOpen,
  pendingCredentialDelete,
  credentialDeleteBusy,
  pendingCredentialDeleteDescription,
  requestCredentialDelete,
  confirmCredentialDelete,
  cancelCredentialDelete,
} = useCredentialDeleteFlow({
  t,
  showToast,
  getUsages: getDeleteUsages,
  async onDeleted(pending) {
    credentials.value = credentials.value.filter((credential) => credential.id !== pending.id);
    await refreshCredentialUsages();
    if (editingId.value === pending.id) closeEditor();
  },
  async onFailed(error) {
    formError.value = String(error);
    await refreshCredentialUsages();
  },
});

watch(
  [() => route.name, () => route.query.edit, () => credentials.value],
  openCredentialEditorFromRoute,
);

onBeforeUnmount(() => {
  unmounted = true;
});
</script>

<template>
  <div class="cred-root">
    <div class="relationship-toolbar">
      <div class="relationship-title-group">
        <ShieldCheck
          :size="18"
          stroke-width="1.6"
          class="text-accent"
        />
        <div>
          <h2 class="ui-page-title">
            {{ t("credentials.title") }}
          </h2>
          <p class="ui-page-desc">
            {{ t("credentials.description") }}
          </p>
        </div>
      </div>

      <div class="relationship-stats">
        <span>{{ t("relationshipGraph.views.credential") }}</span>
        <span>{{
          t("relationshipGraph.stats.connections", { count: graphConnections.length })
        }}</span>
        <span>{{ t("relationshipGraph.stats.credentials", { count: credentials.length }) }}</span>
        <span>{{ t("relationshipGraph.stats.edges", { count: relationshipEdgeCount }) }}</span>
      </div>

      <div class="relationship-actions">
        <ToggleGroupRoot
          :model-value="credentialLayoutMode"
          type="single"
          class="settings-tab-switcher credential-layout-switch"
          :aria-label="t('credentials.layout.label')"
          @update:model-value="setCredentialLayoutMode"
        >
          <AppTooltip
            :content="t('credentials.layout.graph')"
            side="bottom"
          >
            <ToggleGroupItem
              value="graph"
              class="settings-tab-option credential-layout-option"
              :aria-label="t('credentials.layout.graph')"
            >
              <GitBranch
                class="settings-tab-icon"
                :size="18"
                stroke-width="1.8"
              />
            </ToggleGroupItem>
          </AppTooltip>
          <AppTooltip
            :content="t('credentials.layout.cards')"
            side="bottom"
          >
            <ToggleGroupItem
              value="cards"
              class="settings-tab-option credential-layout-option"
              :aria-label="t('credentials.layout.cards')"
            >
              <Grid2X2
                class="settings-tab-icon"
                :size="18"
                stroke-width="1.8"
              />
            </ToggleGroupItem>
          </AppTooltip>
        </ToggleGroupRoot>

        <button
          type="button"
          class="credential-toolbar-button credential-toolbar-primary"
          @click="startAdd('password')"
        >
          <CirclePlus
            :size="14"
            stroke-width="2"
          />
          <span>{{ t("credentials.add") }}</span>
        </button>
        <button
          type="button"
          class="credential-toolbar-button credential-toolbar-danger"
          :disabled="!unusedCount || isCleaning"
          @click="requestCleanupUnused"
        >
          <Trash2
            :size="14"
            stroke-width="1.8"
          />
          <span>{{ t("credentials.cleanup.action") }}</span>
        </button>
      </div>
    </div>

    <div class="cred-content">
      <CredentialGraphView
        v-if="isGraphLayout"
        :credentials="credentials"
        :connections="graphConnections"
        :get-usages="getDeleteUsages"
        :loading="loading"
        :load-error="loadError"
        :reload="loadCredentialState"
        @request-delete="requestRemove"
      />

      <section
        v-else
        class="cred-list-pane"
      >
        <div
          v-if="loadError || (formError && !addingType)"
          class="cred-list-error"
        >
          {{ loadError || formError }}
        </div>

        <div
          v-if="!credentials.length && !addingType"
          class="ui-empty-state px-[24px] py-[60px] text-md"
        >
          <ShieldCheck
            :size="32"
            stroke-width="1.2"
            class="text-text-tertiary mb-[12px]"
          />
          <p>{{ t("credentials.empty") }}</p>
        </div>

        <div
          v-else
          ref="listRef"
          class="cred-list"
          :class="{ 'cred-list-dragging': dragging }"
        >
          <div
            v-for="cred in credentialCards"
            :key="cred.id"
            class="cred-card"
            :data-id="cred.id"
          >
            <div class="cred-card-header">
              <div class="cred-card-main">
                <div
                  class="cred-card-icon"
                  :class="cred.credType === 'key' ? 'cred-icon-key' : 'cred-icon-pw'"
                >
                  <KeyRound
                    v-if="cred.credType === 'key'"
                    :size="15"
                    stroke-width="1.8"
                  />
                  <Lock
                    v-else
                    :size="15"
                    stroke-width="1.8"
                  />
                </div>
                <div class="cred-card-heading">
                  <AppTooltip
                    overflow-only
                    :content="cred.name"
                    side="top"
                  >
                    <span
                      class="cred-card-name"
                    >{{ cred.name }}</span>
                  </AppTooltip>
                  <div class="cred-card-badges">
                    <span
                      class="cred-card-badge"
                      :class="cred.credType === 'key' ? 'badge-key' : 'badge-pw'"
                    >
                      {{ t(`credentials.credTypes.${cred.credType}`) }}
                    </span>
                    <span
                      class="cred-card-badge"
                      :class="cred.usages.length ? 'badge-used' : 'badge-unused'"
                    >
                      {{
                        cred.usages.length
                          ? t("credentials.card.usedCount", { count: cred.usages.length })
                          : t("credentials.card.unused")
                      }}
                    </span>
                  </div>
                  <div class="cred-card-compact-meta">
                    <span class="cred-card-meta-label">{{ t("credentials.card.references") }}</span>
                    <div
                      v-if="cred.usages.length"
                      class="cred-card-usage-list"
                    >
                      <span
                        v-for="usage in cred.usages"
                        :key="`${usage.connectionId}:${usage.relation}`"
                        class="cred-card-usage-item"
                      >
                        <AppTooltip
                          overflow-only
                          :content="usage.connectionName || usage.connectionId"
                          side="top"
                        >
                          <span class="cred-card-usage-name">
                            {{ usage.connectionName || usage.connectionId }}
                          </span>
                        </AppTooltip>
                      </span>
                    </div>
                    <span
                      v-else
                      class="cred-card-empty-value"
                    >
                      {{ t("credentials.card.noReferences") }}
                    </span>
                  </div>
                </div>
              </div>
              <div class="cred-card-actions">
                <AppTooltip
                  :content="t('actions.edit')"
                  side="top"
                >
                  <button
                    :aria-label="t('actions.edit')"
                    type="button"
                    class="ui-row-action"
                    @click="startEdit(cred)"
                  >
                    <Pencil
                      :size="13"
                      stroke-width="1.8"
                    />
                  </button>
                </AppTooltip>
                <AppTooltip
                  :content="t('actions.delete')"
                  side="top"
                >
                  <button
                    :aria-label="t('actions.delete')"
                    type="button"
                    class="ui-row-action ui-row-action-danger"
                    @click="requestRemove(cred)"
                  >
                    <Trash2
                      :size="13"
                      stroke-width="1.8"
                    />
                  </button>
                </AppTooltip>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>

    <DialogRoot
      :open="credentialDialogOpen"
      @update:open="onCredentialDialogOpenChange"
    >
      <ModalPortal>
        <DialogOverlay class="dialog-overlay conn-dialog-overlay" />
        <DialogContent class="dialog-content conn-dialog dialog-editor">
          <header class="conn-dialog-header">
            <div
              class="conn-dialog-header-icon"
              aria-hidden="true"
            >
              <component
                :is="editingId ? SquarePen : CirclePlus"
                :size="16"
                stroke-width="1.8"
              />
            </div>
            <div class="flex-1 min-w-0">
              <DialogTitle class="conn-dialog-title">
                {{ credentialDialogTitle }}
              </DialogTitle>
              <DialogDescription class="conn-dialog-desc">
                {{ t("credentials.description") }}
              </DialogDescription>
            </div>
            <DialogClose as-child>
              <button
                type="button"
                class="ui-icon-button shrink-0"
                :aria-label="t('actions.closeDialog')"
              >
                <X
                  :size="15"
                  stroke-width="1.8"
                />
              </button>
            </DialogClose>
          </header>

          <form
            class="conn-dialog-body"
            :autocomplete="NO_NATIVE_AUTOCOMPLETE"
            @submit.prevent="addCredential"
          >
            <div class="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-[8px]">
              <button
                type="button"
                class="conn-protocol-card"
                :class="addingType === 'password' ? 'ui-nav-item-active' : ''"
                @click="selectCredentialType('password')"
              >
                <Lock
                  :size="14"
                  stroke-width="1.8"
                />
                {{ t("credentials.credTypes.password") }}
              </button>
              <button
                type="button"
                class="conn-protocol-card"
                :class="addingType === 'key' ? 'ui-nav-item-active' : ''"
                @click="selectCredentialType('key')"
              >
                <KeyRound
                  :size="14"
                  stroke-width="1.8"
                />
                {{ t("credentials.credTypes.key") }}
              </button>
            </div>

            <template v-if="addingType === 'password'">
              <label class="conn-field-group">
                <span class="conn-field-label">{{ t("credentials.fields.name") }}</span>
                <input
                  v-model="passwordForm.name"
                  class="ui-input"
                  :name="appFieldNames.credentialName"
                  :autocomplete="NO_NATIVE_AUTOCOMPLETE"
                  :placeholder="t('credentials.fields.namePlaceholder')"
                >
              </label>
              <label class="conn-field-group">
                <span class="conn-field-label">{{ t("credentials.fields.password") }}</span>
                <input
                  v-model="passwordForm.password"
                  type="password"
                  class="ui-input"
                  :name="appFieldNames.password"
                  :placeholder="
                    passwordForm.password === undefined
                      ? t('credentials.fields.keepPassword')
                      : t('credentials.fields.blankPassword')
                  "
                  :autocomplete="NO_NATIVE_AUTOCOMPLETE"
                  @keydown.delete="passwordForm.password ??= ''"
                >
              </label>
            </template>

            <template v-else>
              <label class="conn-field-group">
                <span class="conn-field-label">{{ t("credentials.fields.name") }}</span>
                <input
                  v-model="keyForm.name"
                  class="ui-input"
                  :name="appFieldNames.credentialName"
                  :autocomplete="NO_NATIVE_AUTOCOMPLETE"
                  :placeholder="t('credentials.fields.namePlaceholder')"
                >
              </label>
              <label class="conn-field-group">
                <span class="conn-field-label">{{ t("credentials.fields.passphrase") }}</span>
                <input
                  v-model="keyForm.passphrase"
                  type="password"
                  class="ui-input"
                  :name="appFieldNames.keyPassphrase"
                  :autocomplete="NO_NATIVE_AUTOCOMPLETE"
                  :placeholder="t('credentials.fields.passphrasePlaceholder')"
                >
              </label>
              <div class="conn-field-group">
                <div class="conn-field-heading">
                  <span class="conn-field-label">{{ t("credentials.fields.privateKey") }}</span>
                  <button
                    type="button"
                    class="cred-file-btn"
                    @click.stop="pickPrivateKeyFile"
                  >
                    <FileKey
                      :size="12"
                      stroke-width="1.8"
                    />
                    {{ t("credentials.fields.readPrivateKeyFile") }}
                  </button>
                </div>
                <textarea
                  v-model="keyForm.privateKey"
                  class="ui-input conn-textarea"
                  :name="appFieldNames.privateKey"
                  :autocomplete="NO_NATIVE_AUTOCOMPLETE"
                  :placeholder="
                    editingId
                      ? t('credentials.fields.keepSecretPlaceholder')
                      : t('credentials.fields.privateKeyPlaceholder')
                  "
                  rows="3"
                />
              </div>
            </template>

            <span
              v-if="formError"
              class="conn-field-error"
            >{{ formError }}</span>
          </form>

          <footer class="conn-dialog-footer">
            <DialogClose as-child>
              <button
                type="button"
                class="ui-button-secondary"
              >
                {{ t("actions.cancel") }}
              </button>
            </DialogClose>
            <button
              type="button"
              class="ui-button-primary"
              :disabled="!canSave"
              @click="addCredential"
            >
              {{ t("actions.save") }}
            </button>
          </footer>
        </DialogContent>
      </ModalPortal>
    </DialogRoot>

    <ConfirmDialog
      :open="credentialDeleteOpen"
      tone="danger"
      :loading="credentialDeleteBusy"
      :title="t('relationshipGraph.confirm.credentialDelete.title')"
      :description="pendingCredentialDeleteDescription"
      :confirm-text="t('relationshipGraph.confirm.credentialDelete.confirm')"
      :confirm-icon="Trash2"
      @update:open="onCredentialDeleteOpenChange"
      @confirm="confirmCredentialDelete"
    >
      <div
        v-if="pendingCredentialDelete?.usages?.length"
        class="relationship-delete-usage-list"
      >
        <span
          v-for="usage in pendingCredentialDelete.usages"
          :key="`${usage.connectionId}:${usage.relation}`"
          class="relationship-delete-usage-item"
        >
          <AppTooltip
            overflow-only
            :content="usage.connectionName"
            side="top"
          >
            <span class="relationship-delete-usage-name">{{ usage.connectionName }}</span>
          </AppTooltip>
          <span class="relationship-delete-usage-relation">
            {{ t(`credentials.relations.${usage.relation}`) }}
          </span>
        </span>
      </div>
    </ConfirmDialog>

    <ConfirmDialog
      v-model:open="cleanupConfirmOpen"
      tone="danger"
      :loading="isCleaning"
      :title="t('credentials.cleanup.confirmTitle')"
      :description="t('credentials.cleanup.confirmDescription', { count: unusedCount })"
      :confirm-text="t('credentials.cleanup.confirm')"
      :confirm-icon="Trash2"
      @confirm="confirmCleanupUnused"
    />

    <ConfirmDialog
      :open="typeChangeDialogOpen"
      tone="warning"
      :title="t('credentials.typeChangeConfirm.title')"
      :description="
        t('credentials.typeChangeConfirm.description', {
          count: typeChangeConfirm?.impact.affectedUsages.length || 0,
          names: typeChangeUsageNames(typeChangeConfirm?.impact.affectedUsages || []),
        })
      "
      :confirm-text="t('credentials.typeChangeConfirm.updateExisting')"
      :secondary-text="t('credentials.typeChangeConfirm.createNew')"
      :cancel-text="t('credentials.typeChangeConfirm.cancel')"
      @update:open="
        (open) => {
          if (!open) resolveTypeChangeConfirm(CREDENTIAL_TYPE_CHANGE_ACTION.CANCEL);
        }
      "
      @confirm="resolveTypeChangeConfirm(CREDENTIAL_TYPE_CHANGE_ACTION.UPDATE_EXISTING)"
      @secondary="resolveTypeChangeConfirm(CREDENTIAL_TYPE_CHANGE_ACTION.CREATE_NEW)"
    >
      <div
        v-if="typeChangeConfirm?.impact.affectedUsages.length"
        class="relationship-delete-usage-list"
      >
        <span
          v-for="usage in typeChangeConfirm.impact.affectedUsages"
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
  </div>
</template>
