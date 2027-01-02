<script setup lang="ts">
import AppTooltip from "../AppTooltip.vue";
import { usePrivateKeyPicker } from "../../composables/usePrivateKeyPicker.ts";
import { DialogContent } from "../ModalContent.ts";
import ModalPortal from "../ModalPortal.vue";
import "../../styles/connection-dialog.scss";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  DialogClose,
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
  ListboxItem,
  ListboxItemIndicator,
  ListboxRoot,
  ToggleGroupItem,
  ToggleGroupRoot,
} from "reka-ui";
import {
  Check,
  ChevronDown,
  ChevronUp,
  KeyRound,
  Network,
  Plus,
  Server,
  Trash2,
  X,
} from "@lucide/vue";
import { appFieldNames, NO_NATIVE_AUTOCOMPLETE } from "../../utils/autocomplete.ts";
import { requiresHostKeyVerification } from "../../utils/connectionProtocols.ts";
import type { Credential } from "../../services/credentials.ts";
import UiSelect from "../UiSelect.vue";
import CredentialModeTabs from "./CredentialModeTabs.vue";
import { normalizeJumpHost, validateJumpHosts } from "./jumpHosts.ts";
import type { JumpHostConnection, JumpHostDraft, JumpHostInput } from "./jumpHosts.ts";
import { toCredentialOptions } from "./connectionDialogModel.ts";

type EditableJumpHost = JumpHostDraft & { uid: number };

const props = withDefaults(
  defineProps<{
    open?: boolean;
    jumpHosts?: readonly JumpHostInput[];
    connections?: readonly JumpHostConnection[];
    credentials?: readonly Credential[];
    currentConnectionId?: string;
  }>(),
  {
    open: false,
    jumpHosts: () => [],
    connections: () => [],
    credentials: () => [],
    currentConnectionId: "",
  },
);

const emit = defineEmits<{
  "update:open": [open: boolean];
  "update:jumpHosts": [hops: JumpHostDraft[]];
}>();
const { t } = useI18n();
const selectedIndex = ref(0);
const hops = ref<EditableJumpHost[]>([]);
const { pickPrivateKey, keepDialogOpen } = usePrivateKeyPicker();
async function readKey() {
  const hop = selectedHop.value;
  const key = await pickPrivateKey(t("credentials.fields.choosePrivateKeyTitle"));
  if (key && hop && hop === selectedHop.value && hop.authMethod === "key" && !hop.savedCredentialId)
    hop.privateKey = key;
}
const query = ref("");
const submitted = ref(false);
let sequence = 0;

watch(
  () => props.open,
  (open) => {
    selectedIndex.value = 0;
    submitted.value = false;
    query.value = "";
    hops.value = open
      ? props.jumpHosts.map((hop) => ({ ...normalizeJumpHost(hop), uid: ++sequence }))
      : [];
  },
  { immediate: true },
);

const sshConnections = computed(() =>
  props.connections.filter((connection) => {
    const protocol = (connection.protocol || "ssh").toLowerCase();
    return requiresHostKeyVerification(protocol) && connection.id !== props.currentConnectionId;
  }),
);
const selectedHop = computed(() => hops.value[selectedIndex.value] ?? null);
const selectedConnection = computed(() => connectionById(selectedHop.value?.connectionId));
const hasCredentials = computed(() => props.credentials.length > 0);
const credentialOptions = computed(() => toCredentialOptions(props.credentials, t));
const filteredConnections = computed(() => {
  const term = query.value.trim().toLowerCase();
  return sshConnections.value.filter((c) =>
    [c.name ?? "", connectionSummary(c)].join(" ").toLowerCase().includes(term),
  );
});
watch(selectedHop, () => {
  query.value = "";
});
const issue = computed(() =>
  validateJumpHosts(hops.value, props.connections, props.currentConnectionId, props.credentials),
);

function apply() {
  submitted.value = true;
  if (issue.value) {
    selectedIndex.value = issue.value.index;
    return;
  }
  emit(
    "update:jumpHosts",
    hops.value.map(({ uid: _uid, ...hop }) => hop),
  );
  emit("update:open", false);
}

function connectionById(id: string | undefined) {
  if (!id) return null;
  return sshConnections.value.find((connection) => connection.id === id) ?? null;
}

function connectionSummary(connection: JumpHostConnection | null | undefined) {
  if (!connection) return "";
  const host = connection.host || "-";
  const user = connection.user ? `${connection.user}@` : "";
  const port = connection.port ? `:${connection.port}` : "";
  return `${user}${host}${port}`;
}

function hopMode(hop: JumpHostDraft | null | undefined): string {
  if (!hop) return "connection";
  return hop.source || (hop.connectionId ? "connection" : "manual");
}

function hopTitle(hop: JumpHostDraft | null | undefined, index: number) {
  if (hop?.connectionId) {
    return (
      connectionById(hop.connectionId)?.name ||
      t("connectionDialog.jumpHostsEditor.missingConnection")
    );
  }
  if (hopMode(hop) === "connection") {
    return t("connectionDialog.jumpHostsEditor.chooseConnection");
  }
  if (hop?.host) return hop.host;
  return t("connectionDialog.fields.jumpHop", { index: index + 1 });
}

function hopSubtitle(hop: JumpHostDraft | null | undefined) {
  if (hop?.connectionId) {
    return connectionSummary(connectionById(hop.connectionId));
  }
  if (hopMode(hop) === "connection") {
    return t("connectionDialog.jumpHostsEditor.existingConnection");
  }
  const credential = props.credentials.find((item) => item.id === hop?.savedCredentialId);
  const user = hop?.user ? `${hop.user}@` : "";
  const host = hop?.host || t("connectionDialog.jumpHostsEditor.manualHost");
  const port = hop?.port ? `:${hop.port}` : "";
  return credential ? `${user}${host}${port} · ${credential.name}` : `${user}${host}${port}`;
}

function addHop() {
  hops.value.push({
    uid: ++sequence,
    source: sshConnections.value.length ? "connection" : "manual",
    connectionId: "",
    host: "",
    user: "",
    port: "",
    authMethod: "password",
    privateKey: "",
    keyPassphrase: "",
    password: "",
    savedCredentialId: "",
  });
  selectedIndex.value = hops.value.length - 1;
}

function changeSource(value: unknown) {
  const hop = selectedHop.value;
  if (typeof value !== "string" || !value || !hop || value === hop.source) return;
  Object.assign(hop, {
    source: value,
    connectionId: "",
    host: "",
    port: "",
    user: "",
    authMethod: "password",
    savedCredentialId: "",
    privateKey: "",
    keyPassphrase: "",
    password: "",
  });
}

function onSelectConnection(value: unknown) {
  const hop = selectedHop.value;
  if (typeof value === "string" && hop) hop.connectionId = value;
}

function changeAuth(method: string) {
  const hop = selectedHop.value;
  if (!method || !hop) return;
  Object.assign(hop, {
    authMethod: method,
    savedCredentialId: "",
    privateKey: "",
    keyPassphrase: "",
    password: "",
  });
}

function selectCredential(id: string | number) {
  const hop = selectedHop.value;
  const credential = props.credentials.find((item) => item.id === id);
  if (credential && hop)
    Object.assign(hop, {
      savedCredentialId: String(credential.id),
      authMethod: credential.credType || "password",
      privateKey: "",
      keyPassphrase: "",
      password: "",
    });
}

function removeHop() {
  hops.value.splice(selectedIndex.value, 1);
  selectedIndex.value = Math.max(0, Math.min(selectedIndex.value, hops.value.length - 1));
}

function moveHop(offset: number) {
  const index = selectedIndex.value;
  const target = index + offset;
  if (!hops.value[target]) return;
  const [hop] = hops.value.splice(index, 1);
  if (hop) hops.value.splice(target, 0, hop);
  selectedIndex.value = target;
}
</script>

<template>
  <DialogRoot
    :open="open"
    @update:open="emit('update:open', $event)"
  >
    <ModalPortal>
      <DialogOverlay class="dialog-overlay conn-jump-dialog-overlay" />
      <DialogContent
        class="dialog-content conn-jump-dialog"
        @pointer-down-outside="keepDialogOpen"
        @interact-outside="keepDialogOpen"
      >
        <form
          class="contents"
          :autocomplete="NO_NATIVE_AUTOCOMPLETE"
          novalidate
          @submit.prevent="apply"
        >
          <header class="conn-jump-dialog-header">
            <div
              class="conn-dialog-header-icon"
              aria-hidden="true"
            >
              <Network
                :size="16"
                stroke-width="1.8"
              />
            </div>
            <div class="min-w-0 flex-1">
              <DialogTitle class="conn-dialog-title">
                {{ t("connectionDialog.jumpHostsEditor.title") }}
              </DialogTitle>
              <DialogDescription class="conn-dialog-desc">
                {{ t("connectionDialog.jumpHostsEditor.description") }}
              </DialogDescription>
            </div>
            <DialogClose as-child>
              <button
                type="button"
                class="ui-icon-button"
                :aria-label="t('actions.closeDialog')"
              >
                <X
                  :size="15"
                  stroke-width="1.8"
                />
              </button>
            </DialogClose>
          </header>

          <div class="conn-jump-dialog-body">
            <aside class="conn-jump-chain-pane">
              <div class="conn-jump-chain-heading">
                <span>{{ t("connectionDialog.jumpHostsEditor.chain") }}</span>
                <button
                  type="button"
                  class="ui-row-action"
                  @click="addHop"
                >
                  <Plus
                    :size="13"
                    stroke-width="1.8"
                  />
                  {{ t("actions.add") }}
                </button>
              </div>

              <div
                v-if="!hops.length"
                class="conn-jump-editor-empty"
              >
                {{ t("connectionDialog.jumpHostsEditor.emptyChain") }}
              </div>

              <div
                v-else
                class="conn-jump-chain-list"
              >
                <button
                  v-for="(hop, index) in hops"
                  :key="hop.uid"
                  type="button"
                  class="conn-jump-chain-item"
                  :data-state="index === selectedIndex ? 'checked' : undefined"
                  :aria-pressed="index === selectedIndex"
                  @click="selectedIndex = index"
                >
                  <div class="conn-jump-chain-select">
                    <span class="conn-jump-chain-step">{{ index + 1 }}</span>
                    <span class="conn-jump-chain-copy">
                      <span class="conn-jump-chain-title">{{ hopTitle(hop, index) }}</span>
                      <span class="conn-jump-chain-subtitle">{{ hopSubtitle(hop) }}</span>
                    </span>
                  </div>
                </button>
              </div>
            </aside>

            <section class="conn-jump-detail-pane">
              <template v-if="selectedHop">
                <div class="conn-jump-detail-heading">
                  <div>
                    <span class="conn-field-label">
                      {{ t("connectionDialog.fields.jumpHop", { index: selectedIndex + 1 }) }}
                    </span>
                  </div>
                  <div class="conn-jump-chain-actions">
                    <AppTooltip
                      :content="t('connectionDialog.jumpHostsEditor.up')"
                      side="top"
                    >
                      <button
                        type="button"
                        :aria-label="t('connectionDialog.jumpHostsEditor.up')"
                        class="ui-row-action"
                        :disabled="selectedIndex === 0"
                        @click.stop="moveHop(-1)"
                      >
                        <ChevronUp
                          :size="13"
                          stroke-width="1.8"
                        />
                      </button>
                    </AppTooltip>
                    <AppTooltip
                      :content="t('connectionDialog.jumpHostsEditor.down')"
                      side="top"
                    >
                      <button
                        type="button"
                        :aria-label="t('connectionDialog.jumpHostsEditor.down')"
                        class="ui-row-action"
                        :disabled="selectedIndex === hops.length - 1"
                        @click.stop="moveHop(1)"
                      >
                        <ChevronDown
                          :size="13"
                          stroke-width="1.8"
                        />
                      </button>
                    </AppTooltip>
                    <AppTooltip
                      :content="t('connectionDialog.jumpHostsEditor.remove')"
                      side="top"
                    >
                      <button
                        type="button"
                        :aria-label="t('connectionDialog.jumpHostsEditor.remove')"
                        class="ui-row-action ui-row-action-danger"
                        @click.stop="removeHop()"
                      >
                        <Trash2
                          :size="13"
                          stroke-width="1.8"
                        />
                      </button>
                    </AppTooltip>
                  </div>
                </div>
                <ToggleGroupRoot
                  :model-value="hopMode(selectedHop)"
                  type="single"
                  class="conn-seg-tabs"
                  @update:model-value="changeSource"
                >
                  <ToggleGroupItem
                    value="connection"
                    class="conn-seg-tab"
                  >
                    <Server
                      :size="11"
                      stroke-width="2"
                    />
                    {{ t("connectionDialog.jumpHostsEditor.existingConnection") }}
                  </ToggleGroupItem>
                  <ToggleGroupItem
                    value="manual"
                    class="conn-seg-tab"
                  >
                    <KeyRound
                      :size="11"
                      stroke-width="2"
                    />
                    {{ t("connectionDialog.jumpHostsEditor.manualHost") }}
                  </ToggleGroupItem>
                </ToggleGroupRoot>

                <template v-if="hopMode(selectedHop) === 'connection'">
                  <div
                    v-if="!sshConnections.length"
                    class="conn-jump-editor-empty"
                  >
                    {{ t("connectionDialog.jumpHostsEditor.noConnections") }}
                  </div>
                  <input
                    v-else
                    v-model="query"
                    type="search"
                    class="ui-input ui-fill-inline"
                    :placeholder="t('connectionDialog.jumpHostsEditor.search')"
                    :aria-label="t('connectionDialog.jumpHostsEditor.search')"
                    @keydown.enter.prevent
                  >
                  <div
                    v-if="sshConnections.length && !filteredConnections.length"
                    class="conn-jump-editor-empty"
                  >
                    {{ t("connectionDialog.jumpHostsEditor.noMatches") }}
                  </div>
                  <ListboxRoot
                    v-if="filteredConnections.length"
                    :model-value="selectedHop.connectionId"
                    selection-behavior="replace"
                    class="conn-jump-picker-list"
                    @update:model-value="onSelectConnection"
                  >
                    <ListboxItem
                      v-for="connection in filteredConnections"
                      :key="connection.id"
                      :value="connection.id"
                      as="button"
                      type="button"
                      class="conn-jump-picker-card"
                    >
                      <span class="conn-jump-picker-icon">
                        <Server
                          :size="16"
                          stroke-width="1.8"
                        />
                      </span>
                      <span class="conn-jump-picker-main">
                        <span class="conn-jump-picker-name">{{ connection.name }}</span>
                        <span class="conn-jump-picker-meta">{{
                          connectionSummary(connection)
                        }}</span>
                      </span>
                      <ListboxItemIndicator class="shrink-0 text-accent">
                        <Check
                          :size="14"
                          stroke-width="2"
                        />
                      </ListboxItemIndicator>
                    </ListboxItem>
                  </ListboxRoot>
                  <div
                    v-if="selectedConnection"
                    class="conn-jump-selected-note"
                  >
                    {{ t("connectionDialog.jumpHostsEditor.inheritsConnection") }}
                  </div>
                </template>

                <template v-else>
                  <div class="conn-host-row">
                    <div class="conn-field-group conn-host-col">
                      <span class="conn-field-label">{{
                        t("connectionDialog.fields.jumpHost")
                      }}</span>
                      <input
                        v-model="selectedHop.host"
                        class="ui-input ui-fill-inline"
                        placeholder="bastion.example.com"
                      >
                    </div>
                    <div class="conn-field-group conn-port-col">
                      <span class="conn-field-label">{{ t("connectionDialog.fields.port") }}</span>
                      <input
                        v-model="selectedHop.port"
                        inputmode="numeric"
                        pattern="[0-9]*"
                        class="ui-input ui-input-port ui-fill-inline"
                        placeholder="22"
                        autocomplete="off"
                      >
                    </div>
                  </div>

                  <div class="conn-field-group">
                    <span class="conn-field-label">{{
                      t("connectionDialog.fields.authMethod")
                    }}</span>
                    <CredentialModeTabs
                      :model-value="
                        selectedHop.savedCredentialId ? 'saved' : selectedHop.authMethod
                      "
                      :methods="['password', 'key']"
                      :show-saved="hasCredentials"
                      @select="changeAuth"
                    />
                  </div>

                  <div class="conn-field-group">
                    <span class="conn-field-label">{{ t("connectionDialog.fields.user") }}</span>
                    <input
                      v-model="selectedHop.user"
                      class="ui-input ui-fill-inline"
                      :name="appFieldNames.user"
                      :placeholder="t('credentials.fields.usernamePlaceholder')"
                      :autocomplete="NO_NATIVE_AUTOCOMPLETE"
                    >
                  </div>

                  <div
                    v-if="selectedHop.savedCredentialId || selectedHop.authMethod === 'saved'"
                    class="conn-field-group"
                  >
                    <span class="conn-field-label">{{
                      t("connectionDialog.fields.savedCredential")
                    }}</span>
                    <UiSelect
                      v-if="hasCredentials"
                      :model-value="selectedHop.savedCredentialId"
                      class="ui-fill-inline"
                      :options="credentialOptions"
                      @update:model-value="selectCredential"
                    />
                  </div>
                  <template v-else-if="selectedHop.authMethod === 'key'">
                    <div class="conn-field-group">
                      <div class="conn-field-heading">
                        <label
                          for="jump-key"
                          class="conn-field-label"
                        >{{
                          t("credentials.fields.privateKey")
                        }}</label>
                        <button
                          type="button"
                          class="conn-browse-btn"
                          @click="readKey"
                        >
                          {{ t("credentials.fields.readPrivateKeyFile") }}
                        </button>
                      </div>
                      <textarea
                        id="jump-key"
                        v-model="selectedHop.privateKey"
                        rows="5"
                        spellcheck="false"
                        class="ui-input conn-textarea ui-fill-inline"
                        :placeholder="t('credentials.fields.privateKeyPlaceholder')"
                      />
                    </div>
                    <label class="conn-field-group"><span class="conn-field-label">{{
                                                      t("connectionDialog.fields.keyPassphrase")
                                                    }}</span>
                      <input
                        v-model="selectedHop.keyPassphrase"
                        type="password"
                        class="ui-input ui-fill-inline"
                        :autocomplete="NO_NATIVE_AUTOCOMPLETE"
                        :placeholder="t('connectionDialog.fields.keyPassphrasePlaceholder')"
                      ></label>
                  </template>
                  <div
                    v-else
                    class="conn-field-group"
                  >
                    <span class="conn-field-label">{{
                      t("connectionDialog.fields.password")
                    }}</span>
                    <input
                      v-model="selectedHop.password"
                      type="password"
                      :name="appFieldNames.password"
                      class="ui-input ui-fill-inline"
                      :placeholder="t('connectionDialog.jumpHostsEditor.blank')"
                      :autocomplete="NO_NATIVE_AUTOCOMPLETE"
                    >
                  </div>
                </template>
              </template>

              <div
                v-else
                class="conn-jump-editor-empty conn-jump-detail-empty"
              >
                {{ t("connectionDialog.jumpHostsEditor.emptyDetail") }}
              </div>
            </section>
          </div>

          <footer class="conn-jump-dialog-footer">
            <span
              v-if="submitted && issue"
              role="alert"
              class="conn-field-error mr-auto"
            >{{ t("connectionDialog.fields.jumpHop", { index: issue.index + 1 }) }} ·
              {{ t("connectionDialog.validation." + issue.key) }}</span>
            <DialogClose as-child>
              <button
                type="button"
                class="ui-button"
              >
                {{ t("actions.cancel") }}
              </button>
            </DialogClose>
            <button
              type="submit"
              class="ui-button-primary"
            >
              {{ t("actions.done") }}
            </button>
          </footer>
        </form>
      </DialogContent>
    </ModalPortal>
  </DialogRoot>
</template>
