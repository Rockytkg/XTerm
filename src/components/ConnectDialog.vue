<script setup lang="ts">
import { DialogContent } from "./ModalContent.ts";
import ModalPortal from "./ModalPortal.vue";
import { computed, ref, useSlots } from "vue";
import { useI18n } from "vue-i18n";
import {
  DialogClose,
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from "reka-ui";
import { ArrowRight, ListChecks, Plus, X } from "@lucide/vue";
import AddConnectionDialog from "./AddConnectionDialog.vue";
import { createLogger } from "../utils/logger.ts";
import SessionProtocolBadge from "./SessionProtocolBadge.vue";
import { connectionEndpointLabel } from "../utils/connectionProtocols.ts";
import type { ConnectionListItem } from "../stores/connectionTypes.ts";
import "../styles/dialogs-connect.scss";

const props = withDefaults(
  defineProps<{
    // 外部父组件仍可能透传未类型化的 unknown[]，内部先守卫为连接项再渲染。
    connections: readonly unknown[];
    allowCreateConnection?: boolean;
    open?: boolean;
    protocolFilter?: string;
  }>(),
  {
    // 显式 default 键阻止 Vue 把缺省 Boolean 强转为 false，保留非受控回退。
    open: undefined,
    allowCreateConnection: true,
    protocolFilter: "",
  },
);
const emit = defineEmits<{
  connect: [id: string];
  "connection-created": [payload: { id: string }];
  "update:open": [open: boolean];
}>();
const { t } = useI18n();
const slots = useSlots();
const logger = createLogger("frontend.connection.connect_dialog");

const internalOpen = ref(false);
const createDialogOpen = ref(false);
const dialogOpen = computed({
  get: () => props.open ?? internalOpen.value,
  set(value) {
    internalOpen.value = value;
    emit("update:open", value);
  },
});
function isConnectionListItem(value: unknown): value is ConnectionListItem {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "protocol" in value &&
    typeof value.protocol === "string"
  );
}

const connectionItems = computed(() => props.connections.filter(isConnectionListItem));
const selectableConnections = computed(() => {
  const protocolFilter = props.protocolFilter.trim().toLowerCase();
  if (!protocolFilter) return connectionItems.value;
  return connectionItems.value.filter((conn) => (conn.protocol || "ssh") === protocolFilter);
});
const emptyMessage = computed(() => {
  if (props.protocolFilter === "ssh" && !props.allowCreateConnection) {
    return t("connectDialog.emptySshOnly");
  }
  return t("connectDialog.empty");
});

function connect(conn: ConnectionListItem) {
  logger.info("connection.connect", { name: conn.name, protocol: conn.protocol });
  emit("connect", conn.id);
  dialogOpen.value = false;
}

function openCreateDialog() {
  if (!props.allowCreateConnection) return;
  createDialogOpen.value = true;
}

function onCreateDialogOpenChange(value: boolean) {
  createDialogOpen.value = value;
  if (!value && dialogOpen.value) {
    dialogOpen.value = false;
  }
}

function onConnectionCreated(payload: { id: string }) {
  createDialogOpen.value = false;
  dialogOpen.value = false;
  emit("connection-created", payload);
}
</script>

<template>
  <DialogRoot v-model:open="dialogOpen">
    <DialogTrigger
      v-if="slots.default"
      as-child
    >
      <slot />
    </DialogTrigger>
    <ModalPortal>
      <DialogOverlay class="dialog-overlay connect-dialog-overlay" />
      <DialogContent class="dialog-content connect-dialog-content">
        <header class="connect-dialog-header">
          <div
            class="connect-dialog-header-icon"
            aria-hidden="true"
          >
            <ListChecks
              :size="18"
              stroke-width="1.8"
            />
          </div>
          <div class="connect-dialog-heading">
            <DialogTitle class="connect-dialog-title">
              {{ t("connectDialog.title") }}
            </DialogTitle>
            <DialogDescription class="connect-dialog-desc">
              {{ t("connectDialog.description") }}
            </DialogDescription>
          </div>
          <DialogClose as-child>
            <button
              type="button"
              class="ui-icon-button connect-dialog-close"
              :aria-label="t('actions.closeDialog')"
            >
              <X
                :size="16"
                stroke-width="1.8"
              />
            </button>
          </DialogClose>
        </header>

        <div class="connect-dialog-body">
          <div
            v-if="!selectableConnections.length"
            class="connect-dialog-empty"
          >
            <SessionProtocolBadge
              class="connect-dialog-empty-icon"
              :size="20"
              :stroke-width="1.7"
            />
            <p>{{ emptyMessage }}</p>
          </div>
          <button
            v-for="conn in selectableConnections"
            :key="conn.id"
            type="button"
            class="connect-dialog-option"
            :aria-label="`${t('actions.connect')} ${conn.name || connectionEndpointLabel(conn)}`"
            @click="connect(conn)"
          >
            <SessionProtocolBadge :protocol="conn.protocol" />
            <span class="connect-dialog-option-main">
              <span class="connect-dialog-option-name">{{ conn.name || "-" }}</span>
              <span class="connect-dialog-option-endpoint">{{
                connectionEndpointLabel(conn)
              }}</span>
            </span>
            <span class="connect-dialog-option-side">
              <span class="connect-dialog-protocol">{{
                (conn.protocol || "ssh").toUpperCase()
              }}</span>
              <span class="connect-dialog-action">
                <span>{{ t("actions.connect") }}</span>
                <ArrowRight
                  :size="13"
                  stroke-width="1.9"
                  aria-hidden="true"
                />
              </span>
            </span>
          </button>
        </div>

        <footer class="connect-dialog-footer">
          <DialogClose as-child>
            <button
              type="button"
              class="ui-button-secondary"
            >
              {{ t("actions.cancel") }}
            </button>
          </DialogClose>
          <button
            v-if="allowCreateConnection"
            type="button"
            class="ui-button-primary connect-dialog-new"
            @click="openCreateDialog"
          >
            <Plus
              :size="13"
              stroke-width="2"
            />
            {{ t("actions.newConnection") }}
          </button>
        </footer>
        <AddConnectionDialog
          :open="createDialogOpen"
          :connections="connectionItems"
          @update:open="onCreateDialogOpenChange"
          @save="onConnectionCreated"
        />
      </DialogContent>
    </ModalPortal>
  </DialogRoot>
</template>
