<script setup lang="ts">
import { DialogContent } from "./ModalContent.ts";
import ModalPortal from "./ModalPortal.vue";
import "../styles/connection-dialog.scss";
import { computed, reactive, ref, useSlots, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  DialogClose,
  DialogDescription,
  DialogOverlay,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from "reka-ui";
import { CirclePlus, SquarePen, X } from "@lucide/vue";
import { loadCredentials } from "../services/credentials.ts";
import type { Credential } from "../services/credentials.ts";
import { listSerialPorts } from "../services/system.ts";
import type { SerialPortInfo } from "../services/system.ts";
import { usePrivateKeyPicker } from "../composables/usePrivateKeyPicker.ts";
import type { ConnectionListItem, ConnectionProfile } from "../stores/connectionTypes.ts";
import { createConnection, getConnection, updateConnectionProfile } from "../services/workspace.ts";
import { findAutofocusTarget } from "../utils/focusTarget.ts";
import {
  CONNECTION_PROTOCOLS,
  isRdpProtocol,
  isSerialProtocol,
  isVncProtocol,
  requiresPasswordCredential,
  requiresHostKeyVerification,
  supportsSavedCredential,
} from "../utils/connectionProtocols.ts";
import { createLogger } from "../utils/logger.ts";
import ConnectionProtocolPicker from "./connection-dialog/ConnectionProtocolPicker.vue";
import ConnectionSessionOptions from "./connection-dialog/ConnectionSessionOptions.vue";
import { validateJumpHosts } from "./connection-dialog/jumpHosts.ts";
import JumpHostEditorDialog from "./connection-dialog/JumpHostEditorDialog.vue";
import RdpConnectionFields from "./connection-dialog/RdpConnectionFields.vue";
import SerialConnectionFields from "./connection-dialog/SerialConnectionFields.vue";
import SshConnectionFields from "./connection-dialog/SshConnectionFields.vue";
import TelnetConnectionFields from "./connection-dialog/TelnetConnectionFields.vue";
import VncConnectionFields from "./connection-dialog/VncConnectionFields.vue";
import {
  buildConnectionProfile,
  createProtocolDraft,
  resetProtocolDrafts,
  toConnectionProtocol,
} from "./connection-dialog/connectionDialogModel.ts";
import type {
  ConnectionDialogForm,
  ConnectionFieldErrors,
  ConnectionProtocolDrafts,
  ConnectionProfileInput,
  ConnectionProtocol,
} from "./connection-dialog/connectionDialogModel.ts";

const props = withDefaults(
  defineProps<{
    editConnection?: ConnectionListItem | ConnectionProfile | null;
    connections?: readonly ConnectionListItem[];
    open?: boolean;
  }>(),
  {
    // 显式 default 键阻止 Vue 把缺省 Boolean 强转为 false，保留非受控回退。
    open: undefined,
    editConnection: null,
    connections: () => [],
  },
);
const emit = defineEmits<{
  save: [payload: { id: string }];
  "update:open": [open: boolean];
}>();
const { t } = useI18n();
const slots = useSlots();
const logger = createLogger("frontend.connection.add_dialog");

const internalOpen = ref(false);
const dialogOpen = computed({
  get: () => props.open ?? internalOpen.value,
  set(value) {
    internalOpen.value = value;
    emit("update:open", value);
  },
});
const activeProtocol = ref<ConnectionProtocol>("ssh");
const jumpHostEditorOpen = ref(false);
// 等编辑配置和凭证加载完成后再置 true，让表单直接以最终状态首次渲染，
// 避免异步数据返回时从“密码”闪烁切换到“已保存凭证”。
const dialogReady = ref(false);
const dialogFormEl = ref<HTMLFormElement | null>(null);
const loadedEditProfile = ref<ConnectionProfileInput | null>(null);

// 加载期仅表单区隐藏，弹窗壳先完成初始聚焦；就绪后把焦点交给主输入框，
// 但不打断用户已聚焦的表单控件或上层弹窗内的焦点。
watch(
  dialogReady,
  (ready) => {
    if (!ready || !dialogOpen.value || dialogFormEl.value?.contains(document.activeElement)) return;
    findAutofocusTarget(dialogFormEl.value)?.focus({ preventScroll: true });
  },
  { flush: "post" },
);
let dialogLoadToken = 0;

const { pickPrivateKey, keepDialogOpen: keepDialogOpenForPrivateKeyPicker } = usePrivateKeyPicker();

const protocolDrafts = reactive<ConnectionProtocolDrafts>({
  ssh: createProtocolDraft("ssh"),
  telnet: createProtocolDraft("telnet"),
  serial: createProtocolDraft("serial"),
  vnc: createProtocolDraft("vnc"),
  rdp: createProtocolDraft("rdp"),
});
const fieldErrors = reactive<Record<ConnectionProtocol, ConnectionFieldErrors>>({
  ssh: {},
  telnet: {},
  serial: {},
  vnc: {},
  rdp: {},
});
const sessionOptionsOpen = reactive<Record<ConnectionProtocol, boolean>>({
  ssh: false,
  telnet: false,
  serial: false,
  vnc: false,
  rdp: false,
});

const detectedSerialPorts = ref<SerialPortInfo[]>([]);
const serialPortsLoading = ref(false);
const credentials = ref<Credential[]>([]);

const activeForm = computed(() => protocolDrafts[activeProtocol.value]);
const activeErrors = computed(() => fieldErrors[activeProtocol.value]);
const isEdit = computed(() => !!props.editConnection);
const isSSH = computed(() => requiresHostKeyVerification(activeProtocol.value));
const isSerial = computed(() => isSerialProtocol(activeProtocol.value));
const isVnc = computed(() => isVncProtocol(activeProtocol.value));
const isRdp = computed(() => isRdpProtocol(activeProtocol.value));

const serialPortOptions = computed(() => [
  { label: t("connectionDialog.auto"), value: "auto" },
  ...detectedSerialPorts.value.map((port) => ({
    label: port.label || port.name,
    value: port.name,
  })),
]);
const baudRateOptions = computed(() => [
  { label: t("connectionDialog.auto"), value: "auto" },
  300,
  1200,
  2400,
  4800,
  9600,
  14400,
  19200,
  38400,
  57600,
  115200,
  230400,
  460800,
  921600,
  1000000,
  2000000,
]);
const dataBitsOptions = [5, 6, 7, 8];
const stopBitsOptions = [1, 2];
const parityOptions = computed(() => [
  { label: t("connectionDialog.serialParity.none"), value: "none" },
  { label: t("connectionDialog.serialParity.odd"), value: "odd" },
  { label: t("connectionDialog.serialParity.even"), value: "even" },
]);
const flowControlOptions = computed(() => [
  { label: t("connectionDialog.serialFlowControl.none"), value: "none" },
  { label: t("connectionDialog.serialFlowControl.software"), value: "software" },
  { label: t("connectionDialog.serialFlowControl.hardware"), value: "hardware" },
]);

function credentialsForProtocol(protocol: string) {
  if (!supportsSavedCredential(protocol)) return [];
  if (requiresPasswordCredential(protocol)) {
    return credentials.value.filter((credential) => credential.credType === "password");
  }
  return credentials.value;
}

const filteredCredentials = computed(() => credentialsForProtocol(activeProtocol.value));
const selectedCredential = computed(() => {
  return (
    filteredCredentials.value.find(
      (credential) => credential.id === activeForm.value.savedCredentialId,
    ) ?? null
  );
});

watch(
  dialogOpen,
  (value) => {
    if (value) {
      void initializeDialog();
    } else {
      dialogLoadToken += 1;
      jumpHostEditorOpen.value = false;
      serialPortsLoading.value = false;
      // DialogContent 的 ModalBody 在退场期间冻结已渲染的正文，不再执行 slot；
      // 立即收起加载态不会改动退场画面，重开加载也统一走 initializeDialog 的重置。
      dialogReady.value = false;
    }
  },
  { immediate: true },
);

function isCurrentDialogLoad(token: number) {
  return dialogOpen.value && token === dialogLoadToken;
}

function resetSessionOptionsState() {
  CONNECTION_PROTOCOLS.forEach((protocol) => {
    sessionOptionsOpen[toConnectionProtocol(protocol)] = false;
  });
}

function clearErrors(protocol: ConnectionProtocol = activeProtocol.value) {
  Object.keys(fieldErrors[protocol]).forEach((key) => delete fieldErrors[protocol][key]);
}

function clearAllErrors() {
  CONNECTION_PROTOCOLS.forEach((protocol) => clearErrors(toConnectionProtocol(protocol)));
}

async function initializeDialog() {
  const token = ++dialogLoadToken;
  dialogReady.value = false;
  resetSessionOptionsState();
  credentials.value = [];
  detectedSerialPorts.value = [];
  serialPortsLoading.value = false;
  loadedEditProfile.value = null;

  let fullProfile: ConnectionProfileInput | null = props.editConnection;
  let loadError: string | null = null;
  try {
    if (props.editConnection?.id) {
      fullProfile = (await getConnection(props.editConnection.id)) ?? props.editConnection;
    }
  } catch (error) {
    loadError = String(error);
  }

  if (!isCurrentDialogLoad(token)) return;
  loadedEditProfile.value = fullProfile ?? null;
  activeProtocol.value = resetProtocolDrafts(protocolDrafts, fullProfile ?? null);
  clearAllErrors();
  if (loadError) {
    fieldErrors[activeProtocol.value].name = loadError;
  }
  if (!isEdit.value || supportsSavedCredential(activeProtocol.value)) {
    try {
      const value = await loadCredentials();
      if (!isCurrentDialogLoad(token)) return;
      credentials.value = Array.isArray(value) ? value : [];
      // 在显示表单前一次性初始化各协议草稿，切换协议时保留用户选择。
      if (!isEdit.value) {
        for (const protocol of CONNECTION_PROTOCOLS) {
          const credential = credentialsForProtocol(protocol)[0];
          if (credential) applyCredential(toConnectionProtocol(protocol), credential);
        }
      }
    } catch (error) {
      if (!isCurrentDialogLoad(token)) return;
      fieldErrors[activeProtocol.value].savedCredentialId = String(error);
    }
  }
  if (isSerialProtocol(activeProtocol.value)) {
    await loadSerialPortsForProtocol(activeProtocol.value, token);
  }
  if (isCurrentDialogLoad(token)) dialogReady.value = true;
}

function selectProtocol(protocol: string) {
  const nextProtocol = toConnectionProtocol(protocol);
  if (isEdit.value || nextProtocol === activeProtocol.value) return;
  activeProtocol.value = nextProtocol;
  if (isSerialProtocol(nextProtocol)) {
    void loadSerialPortsForProtocol(nextProtocol, dialogLoadToken);
  } else {
    detectedSerialPorts.value = [];
    serialPortsLoading.value = false;
  }
}

function validateConnection(commitErrors = true) {
  const protocol = activeProtocol.value;
  const form = protocolDrafts[protocol];
  const nextErrors: ConnectionFieldErrors = {};
  const name = form.name.trim();
  const host = form.host?.trim?.() ?? "";
  const user = form.user?.trim?.() ?? "";
  const port = Number(form.port);

  if (!name) nextErrors.name = t("connectionDialog.validation.nameRequired");

  if (isSerialProtocol(protocol)) {
    if (!form.serialPort)
      nextErrors.serialPort = t("connectionDialog.validation.serialPortRequired");
    if (
      form.baudRate !== "auto" &&
      (!Number.isInteger(Number(form.baudRate)) || Number(form.baudRate) <= 0)
    ) {
      nextErrors.baudRate = t("connectionDialog.validation.baudRateInvalid");
    }
    if (!dataBitsOptions.includes(Number(form.dataBits))) {
      nextErrors.dataBits = t("connectionDialog.validation.serialLineInvalid");
    }
    if (!stopBitsOptions.includes(Number(form.stopBits))) {
      nextErrors.stopBits = t("connectionDialog.validation.serialLineInvalid");
    }
    if (!["none", "odd", "even"].includes(String(form.parity))) {
      nextErrors.parity = t("connectionDialog.validation.serialLineInvalid");
    }
    if (!["none", "software", "hardware"].includes(String(form.flowControl))) {
      nextErrors.flowControl = t("connectionDialog.validation.serialLineInvalid");
    }
  } else {
    if (!host) nextErrors.host = t("connectionDialog.validation.hostRequired");
    else if (/\s/.test(host)) nextErrors.host = t("connectionDialog.validation.hostInvalid");
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      nextErrors.port = t("connectionDialog.validation.portInvalid");
    }

    // 后端 RDP 强制要求用户名（rdp_username_required），在弹窗侧前置拦截。
    if (isRdpProtocol(protocol) && !user) {
      nextErrors.user = t("connectionDialog.validation.userRequired");
    }

    if (requiresHostKeyVerification(protocol)) {
      if (!user) nextErrors.user = t("connectionDialog.validation.userRequired");
      const jumpHosts = Array.isArray(form.jumpHosts) ? form.jumpHosts : [];
      const currentConnectionId = (
        loadedEditProfile.value?.id ||
        props.editConnection?.id ||
        ""
      ).trim();
      const issue = validateJumpHosts(
        jumpHosts,
        props.connections,
        currentConnectionId,
        credentials.value,
      );
      if (issue) nextErrors.jumpHosts = t("connectionDialog.validation." + issue.key);
      if (form.authMethod === "key" && !form.savedCredentialId && !form.privateKey.trim()) {
        nextErrors.savedCredentialId = t("connectionDialog.validation.keyRequired");
      }
    }
  }

  if (commitErrors) {
    clearErrors(protocol);
    Object.assign(fieldErrors[protocol], nextErrors);
  }

  return nextErrors;
}

function clearFieldError(field: keyof ConnectionDialogForm) {
  delete activeErrors.value[field];
}

function updateActiveField(
  field: keyof ConnectionDialogForm,
  value: ConnectionDialogForm[keyof ConnectionDialogForm],
) {
  Object.assign(activeForm.value, { [field]: value });
}

function normalizePort() {
  const form = activeForm.value;
  const numeric = Number.parseInt(String(form.port), 10);
  form.port = Number.isFinite(numeric) ? Math.min(Math.max(numeric, 1), 65535) : "";
}

function onPortInput() {
  const form = activeForm.value;
  form.port = String(form.port).replace(/\D/g, "").slice(0, 5);
  clearFieldError("port");
}

function applyCredential(protocol: ConnectionProtocol, credential: Credential) {
  const form = protocolDrafts[protocol];
  form.savedCredentialId = credential.id;
  form.authMethod = credential.credType || "password";
}

function onCredentialSelect(credentialId: string) {
  const credential = filteredCredentials.value.find((item) => item.id === credentialId);
  if (!credential) return;
  applyCredential(activeProtocol.value, credential);
  clearFieldError("password");
  clearFieldError("savedCredentialId");
  clearFieldError("user");
}

function onAuthMethodChange(method: string) {
  const form = activeForm.value;
  const methodChanged = form.authMethod !== method;
  if (!methodChanged && !form.savedCredentialId) return;
  form.authMethod = method;
  form.savedCredentialId = "";
  if (methodChanged) {
    form.password = "";
    form.privateKey = "";
    form.keyPassphrase = "";
  }
  clearFieldError("password");
  clearFieldError("savedCredentialId");
}

async function pickPrivateKeyFile() {
  try {
    const privateKey = await pickPrivateKey(t("credentials.fields.choosePrivateKeyTitle"));
    if (!privateKey) return;
    activeForm.value.privateKey = privateKey;
    clearFieldError("savedCredentialId");
  } catch (error) {
    activeErrors.value.savedCredentialId = String(error);
  }
}

async function loadSerialPorts() {
  return loadSerialPortsForProtocol("serial", dialogLoadToken);
}

async function loadSerialPortsForProtocol(protocol: string, token: number) {
  if (!isSerialProtocol(protocol)) return;
  serialPortsLoading.value = true;
  try {
    const result = await listSerialPorts();
    let ports: SerialPortInfo[] = Array.isArray(result) ? result : [];
    if (!isCurrentDialogLoad(token) || activeProtocol.value !== protocol) return;
    const serialPort = protocolDrafts.serial.serialPort;
    if (serialPort !== "auto" && !ports.some((port) => port.name === serialPort)) {
      ports = [{ name: serialPort, label: serialPort, kind: "saved" }, ...ports];
    }
    detectedSerialPorts.value = ports;
  } catch (error) {
    if (!isCurrentDialogLoad(token) || activeProtocol.value !== protocol) return;
    detectedSerialPorts.value = [];
    fieldErrors.serial.serialPort = String(error);
  } finally {
    if (isCurrentDialogLoad(token) && activeProtocol.value === protocol) {
      serialPortsLoading.value = false;
    }
  }
}

async function saveConnection() {
  if (Object.keys(validateConnection()).length > 0) return;
  logger.info("connection.save", {
    name: activeForm.value.name,
    protocol: activeProtocol.value,
    mode: isEdit.value ? "edit" : "new",
  });

  // 密码不再此处落凭证库：随 profile 保存为连接级密码（加密入库），
  // 首次连接成功后再询问是否提升到凭证管理。
  const savedCredentialId = activeForm.value.savedCredentialId || undefined;

  const id = props.editConnection?.id ?? "";
  const profile = buildConnectionProfile({
    id,
    protocol: activeProtocol.value,
    form: activeForm.value,
    savedCredentialId,
  });

  try {
    let savedId = id;
    if (props.editConnection?.id) {
      await updateConnectionProfile(id, profile);
    } else {
      const created: unknown = await createConnection(profile);
      savedId =
        typeof created === "string"
          ? created
          : created && typeof created === "object" && "id" in created
            ? String(created.id)
            : id;
    }
    emit("save", { id: savedId });
    clearAllErrors();
    dialogOpen.value = false;
  } catch (error) {
    activeErrors.value.name = String(error);
  }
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
      <DialogOverlay class="dialog-overlay conn-dialog-overlay" />
      <DialogContent
        class="dialog-content conn-dialog"
        @pointer-down-outside="keepDialogOpenForPrivateKeyPicker"
        @interact-outside="keepDialogOpenForPrivateKeyPicker"
      >
        <header class="conn-dialog-header">
          <div
            class="conn-dialog-header-icon"
            aria-hidden="true"
          >
            <component
              :is="isEdit ? SquarePen : CirclePlus"
              :size="16"
              stroke-width="1.8"
            />
          </div>
          <div class="flex-1 min-w-0">
            <DialogTitle class="conn-dialog-title">
              {{ isEdit ? t("connectionDialog.titleEdit") : t("connectionDialog.title") }}
            </DialogTitle>
            <DialogDescription class="conn-dialog-desc">
              {{ t("connectionDialog.description") }}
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
          ref="dialogFormEl"
          class="conn-dialog-body"
          :data-form-loading="!dialogReady"
          autocomplete="off"
          @submit.prevent="saveConnection"
        >
          <ConnectionProtocolPicker
            v-if="!isEdit"
            :model-value="activeProtocol"
            :protocols="CONNECTION_PROTOCOLS"
            @update:model-value="selectProtocol"
          />

          <SshConnectionFields
            v-if="isSSH"
            :form="activeForm"
            :errors="activeErrors"
            :filtered-credentials="filteredCredentials"
            :jump-host-error="activeErrors.jumpHosts || ''"
            @auth-method-change="onAuthMethodChange"
            @clear-field="clearFieldError"
            @credential-select="onCredentialSelect"
            @open-jump-editor="jumpHostEditorOpen = true"
            @normalize-port="normalizePort"
            @pick-private-key="pickPrivateKeyFile"
            @port-input="onPortInput"
            @update-field="updateActiveField"
          />

          <SerialConnectionFields
            v-else-if="isSerial"
            :form="activeForm"
            :errors="activeErrors"
            :filtered-credentials="filteredCredentials"
            :selected-credential="selectedCredential"
            :serial-port-options="serialPortOptions"
            :baud-rate-options="baudRateOptions"
            :data-bits-options="dataBitsOptions"
            :stop-bits-options="stopBitsOptions"
            :parity-options="parityOptions"
            :flow-control-options="flowControlOptions"
            :loading="serialPortsLoading"
            @auth-method-change="onAuthMethodChange"
            @clear-field="clearFieldError"
            @credential-select="onCredentialSelect"
            @refresh-serial-ports="loadSerialPorts"
            @update-field="updateActiveField"
          />

          <VncConnectionFields
            v-else-if="isVnc"
            :form="activeForm"
            :errors="activeErrors"
            :filtered-credentials="filteredCredentials"
            :selected-credential="selectedCredential"
            @auth-method-change="onAuthMethodChange"
            @clear-field="clearFieldError"
            @credential-select="onCredentialSelect"
            @normalize-port="normalizePort"
            @port-input="onPortInput"
            @update-field="updateActiveField"
          />

          <RdpConnectionFields
            v-else-if="isRdp"
            :form="activeForm"
            :errors="activeErrors"
            :filtered-credentials="filteredCredentials"
            :selected-credential="selectedCredential"
            @auth-method-change="onAuthMethodChange"
            @clear-field="clearFieldError"
            @credential-select="onCredentialSelect"
            @normalize-port="normalizePort"
            @port-input="onPortInput"
            @update-field="updateActiveField"
          />

          <TelnetConnectionFields
            v-else
            :form="activeForm"
            :errors="activeErrors"
            :filtered-credentials="filteredCredentials"
            :selected-credential="selectedCredential"
            @auth-method-change="onAuthMethodChange"
            @clear-field="clearFieldError"
            @credential-select="onCredentialSelect"
            @normalize-port="normalizePort"
            @port-input="onPortInput"
            @update-field="updateActiveField"
          />

          <ConnectionSessionOptions
            v-if="!isVnc && !isRdp"
            :form="activeForm"
            :protocol="activeProtocol"
            :open="sessionOptionsOpen[activeProtocol]"
            @update:open="sessionOptionsOpen[activeProtocol] = $event"
            @update-field="updateActiveField"
          />
        </form>

        <JumpHostEditorDialog
          v-if="isSSH"
          :open="jumpHostEditorOpen"
          :jump-hosts="activeForm.jumpHosts"
          :connections="props.connections"
          :credentials="credentials"
          :current-connection-id="loadedEditProfile?.id || props.editConnection?.id || ''"
          @update:open="jumpHostEditorOpen = $event"
          @update:jump-hosts="updateActiveField('jumpHosts', $event)"
        />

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
            :disabled="!dialogReady"
            @click="saveConnection"
          >
            {{ isEdit ? t("actions.save") : t("actions.addConnection") }}
          </button>
        </footer>
      </DialogContent>
    </ModalPortal>
  </DialogRoot>
</template>
