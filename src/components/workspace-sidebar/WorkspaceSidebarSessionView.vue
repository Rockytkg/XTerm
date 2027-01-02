<script setup lang="ts">
import AppTooltip from "../AppTooltip.vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { AppWindow, Cable, Globe2, Monitor, Server } from "@lucide/vue";
import { useToasts } from "../../composables/useToasts.ts";
import { useWorkspaceStore } from "../../stores/workspaceStore.ts";
import {
  setBackendEncodingDetection,
  setBackendRuntimeMetricsEnabled,
} from "../../services/terminalSessions.ts";
import { connectionCan } from "../../utils/connectionCapabilities.ts";
import type { ConnectionListItemPatch } from "../../stores/connectionTypes.ts";
import { createLogger } from "../../utils/logger.ts";
import { errorMessage } from "../../utils/errorReporter.ts";
import {
  isRdpProtocol,
  isSerialProtocol,
  isSshProtocol,
  isTelnetProtocol,
  isVncProtocol,
} from "../../utils/connectionProtocols.ts";
import UiSwitch from "../UiSwitch.vue";
import UiSelect from "../UiSelect.vue";
import {
  BACKSPACE_SENDS,
  BACKSPACE_SENDS_OPTIONS,
  DEFAULT_TERMINAL_ENCODING,
  DEFAULT_TERMINAL_TYPE,
  TERMINAL_TYPE_OPTIONS,
  createEncodingOptions,
} from "../../utils/terminalSessionOptions.ts";
interface SessionViewConnection {
  id?: string | null;
  connectionId?: string | null;
  sessionId?: string | null;
  name?: string;
  status?: string;
  protocol?: string;
  host?: string;
  port?: string | number | null;
  user?: string;
  baudRate?: string | number | null;
  terminalType?: string;
  encoding?: string;
  backspaceSends?: string;
  runtimeMetrics?: boolean;
  vncViewOnly?: boolean;
  vncClipboardSync?: boolean;
  vncScaleMode?: string;
  rdpClipboardSync?: boolean;
  rdpResizeSession?: boolean;
  rdpScaleMode?: string;
  terminalHighlightEnabled?: boolean;
  terminalMorePromptCleanup?: boolean;
  capabilities?: Record<string, unknown> | null;
  [key: string]: unknown;
}

interface SessionViewConnectionState {
  detectedBaudRate?: string | number | null;
  detectedSerialPort?: string;
  [key: string]: unknown;
}

const props = withDefaults(
  defineProps<{
    activeConnection?: SessionViewConnection | null;
    activeConnectionState?: SessionViewConnectionState;
    workingDirectory: string;
  }>(),
  {
    activeConnection: null,
    activeConnectionState: () => ({ status: "idle", error: null }),
  },
);

const { t } = useI18n();
const {
  updateConnection,
  getSessionVncBridge,
  getSessionRdpBridge,
  getSessionActiveChannelId,
  updateSessionCapability,
} = useWorkspaceStore();
const { showToast } = useToasts();
const logger = createLogger("frontend.workspace.sidebar-session");

const protocol = computed(() => props.activeConnection?.protocol);
const protocolLabel = computed(() => protocol.value?.toUpperCase() || "—");
// 与会话列表保持一致：串口 Cable / Telnet Globe2 / VNC Monitor / RDP AppWindow / SSH Server
const protocolIcon = computed(() => {
  if (isSerialProtocol(protocol.value)) return Cable;
  if (isTelnetProtocol(protocol.value)) return Globe2;
  if (isVncProtocol(protocol.value)) return Monitor;
  if (isRdpProtocol(protocol.value)) return AppWindow;
  return Server;
});
const isSerial = computed(() => connectionCan(props.activeConnection, "serialBaudDetection"));
const isSsh = computed(() => isSshProtocol(protocol.value));
const isVnc = computed(() => isVncProtocol(protocol.value));
const isRdp = computed(() => isRdpProtocol(protocol.value));
// 桌面类会话（VNC/RDP）没有终端类开关，侧边栏统一隐藏。
const isDesktop = computed(() => isVnc.value || isRdp.value);
const isRemoteShell = computed(
  () =>
    connectionCan(props.activeConnection, "metrics") ||
    connectionCan(props.activeConnection, "sftp"),
);

const serialPort = computed(
  () => props.activeConnectionState?.detectedSerialPort || props.activeConnection?.port || "—",
);
const baudRate = computed(
  () => props.activeConnectionState?.detectedBaudRate || props.activeConnection?.baudRate || "—",
);

const terminalType = computed(() => props.activeConnection?.terminalType || DEFAULT_TERMINAL_TYPE);
const encoding = computed(() => props.activeConnection?.encoding || DEFAULT_TERMINAL_ENCODING);
const backspaceSends = computed(() =>
  // 只有显式 DEL 是有效覆盖；历史 "AUTO" 等值归一到默认 BS。
  props.activeConnection?.backspaceSends === BACKSPACE_SENDS.DEL
    ? BACKSPACE_SENDS.DEL
    : BACKSPACE_SENDS.BS,
);

const encodingOptions = computed(() => createEncodingOptions(t));
const profileConnectionId = computed(
  () => props.activeConnection?.connectionId || props.activeConnection?.id || "",
);
const frontendSessionId = computed(() => props.activeConnection?.id || "");
const backendSessionId = computed(() => props.activeConnection?.sessionId || "");

const desktopBridgeInfo = computed(() => {
  if (isVnc.value) return getSessionVncBridge(frontendSessionId.value);
  if (isRdp.value) return getSessionRdpBridge(frontendSessionId.value);
  return null;
});
const desktopResolution = computed(() => {
  const bridge = desktopBridgeInfo.value;
  return bridge?.width && bridge?.height ? `${bridge.width} × ${bridge.height}` : "—";
});
const scaleModeOptions = computed(() => {
  const section = isVnc.value ? "vnc" : "rdp";
  return ["fit", "none", "clip"].map((mode) => ({
    label: t(`connectionDialog.${section}.scaleModes.${mode}`),
    value: mode,
  }));
});

async function persistProfileField<K extends keyof ConnectionListItemPatch>(
  field: K,
  value: ConnectionListItemPatch[K],
): Promise<void> {
  if (!profileConnectionId.value) return;
  try {
    const patch: ConnectionListItemPatch = { [field]: value };
    await updateConnection(profileConnectionId.value, patch);
  } catch (error) {
    logger.warn("sidebar-session.profile.persist.failed", error);
    showToast({
      type: "error",
      title: t("notifications.connectionSaveFailed"),
      message: errorMessage(error),
    });
  }
}

function handleEncodingChange(rawValue: string | number): void {
  const value = String(rawValue);
  const normalized = value === DEFAULT_TERMINAL_ENCODING ? undefined : value;
  void persistProfileField("encoding", normalized);
  if (backendSessionId.value) {
    const channelId = getSessionActiveChannelId(frontendSessionId.value);
    // 后台挂起的会话 channel 已清空（channelId 为 null），按 channel 的命令无从投递；
    // profile 字段已持久化，会话恢复前台时按最新 profile 生效。
    if (channelId != null) {
      setBackendEncodingDetection({
        sessionId: backendSessionId.value,
        channelId,
        enabled: !normalized,
        encoding: normalized || null,
      }).catch((error) => logger.warn("sidebar-session.encoding-detection.update.failed", error));
    }
  }
}

function handleBackspaceChange(rawValue: string | number): void {
  const value = String(rawValue);
  // 与弹窗序列化一致：默认值不落库，profile 只保存显式覆盖；前端按键拦截
  // 直接读 activeConnection.backspaceSends，无需后端参与。
  void persistProfileField("backspaceSends", value === BACKSPACE_SENDS.BS ? undefined : value);
}

async function handleRuntimeMetricsChange(enabled: boolean): Promise<void> {
  // 实时生效：先更新后端会话能力（关闭会立即停掉采样循环），再同步前端
  // registry——指标控制器监听 capabilities.metrics 的变化自动启停采样。
  if (backendSessionId.value) {
    try {
      await setBackendRuntimeMetricsEnabled({
        sessionId: backendSessionId.value,
        enabled,
      });
    } catch (error) {
      logger.warn("sidebar-session.runtime-metrics.toggle.failed", error);
      showToast({
        type: "error",
        title: t("notifications.connectionSaveFailed"),
        message: errorMessage(error),
      });
      return;
    }
    updateSessionCapability(frontendSessionId.value, { metrics: enabled });
  }
  // 默认开启，仅在关闭时落库 false。
  void persistProfileField("runtimeMetrics", enabled ? undefined : false);
}
</script>

<template>
  <div
    v-if="activeConnection"
    class="workspace-sidebar-pane"
  >
    <section class="workspace-sidebar-section">
      <div class="workspace-sidebar-section-head">
        <div class="workspace-sidebar-section-icon">
          <component
            :is="protocolIcon"
            :size="16"
            stroke-width="1.8"
          />
        </div>
        <div class="min-w-0">
          <div class="workspace-sidebar-section-kicker">
            {{ t("overview.section") }}
          </div>
          <AppTooltip
            overflow-only
            :content="activeConnection.name || ''"
            side="top"
          >
            <div class="workspace-sidebar-section-title">
              {{ activeConnection.name }}
            </div>
          </AppTooltip>
        </div>
        <span
          class="workspace-sidebar-status-pill"
          :data-status="activeConnection.status"
        >
          <span
            class="ui-status-dot"
            :data-status="activeConnection.status"
            aria-hidden="true"
          />
          {{ t(`status.${activeConnection.status || "offline"}`) }}
        </span>
      </div>

      <div class="workspace-sidebar-endpoint">
        {{ protocolLabel }} · {{ activeConnection.host || activeConnection.port || "-" }}
      </div>

      <div class="workspace-sidebar-metric-grid">
        <template v-if="isRemoteShell">
          <div class="workspace-sidebar-metric">
            <span>{{ t("overview.session.user") }}</span>
            <AppTooltip
              overflow-only
              :content="activeConnection.user || ''"
              side="top"
            >
              <strong>{{ activeConnection.user || "—" }}</strong>
            </AppTooltip>
          </div>
          <div class="workspace-sidebar-metric">
            <span>{{ t("overview.session.path") }}</span>
            <AppTooltip
              overflow-only
              :content="workingDirectory || ''"
              side="top"
            >
              <strong>{{ workingDirectory || "—" }}</strong>
            </AppTooltip>
          </div>
        </template>

        <template v-else-if="isSerial">
          <div class="workspace-sidebar-metric">
            <span>{{ t("overview.session.serialPort") }}</span>
            <strong>{{ serialPort }}</strong>
          </div>
          <div class="workspace-sidebar-metric">
            <span>{{ t("overview.session.baudRate") }}</span>
            <strong>{{ baudRate }}</strong>
          </div>
        </template>

        <template v-else-if="isVnc">
          <div class="workspace-sidebar-metric">
            <span>{{ t("overview.session.desktopName") }}</span>
            <AppTooltip
              overflow-only
              :content="desktopBridgeInfo?.desktopName || ''"
              side="top"
            >
              <strong>{{ desktopBridgeInfo?.desktopName || "—" }}</strong>
            </AppTooltip>
          </div>
          <div class="workspace-sidebar-metric">
            <span>{{ t("overview.session.resolution") }}</span>
            <strong>{{ desktopResolution }}</strong>
          </div>
        </template>

        <template v-else-if="isRdp">
          <div class="workspace-sidebar-metric">
            <span>{{ t("overview.session.user") }}</span>
            <AppTooltip
              overflow-only
              :content="activeConnection.user || ''"
              side="top"
            >
              <strong>{{ activeConnection.user || "—" }}</strong>
            </AppTooltip>
          </div>
          <div class="workspace-sidebar-metric">
            <span>{{ t("overview.session.resolution") }}</span>
            <strong>{{ desktopResolution }}</strong>
          </div>
        </template>

        <template v-else>
          <div class="workspace-sidebar-metric">
            <span>{{ t("overview.session.terminalType") }}</span>
            <strong>{{ terminalType }}</strong>
          </div>
          <div
            v-if="activeConnection.user"
            class="workspace-sidebar-metric"
          >
            <span>{{ t("overview.session.user") }}</span>
            <AppTooltip
              overflow-only
              :content="activeConnection.user || ''"
              side="top"
            >
              <strong>{{ activeConnection.user }}</strong>
            </AppTooltip>
          </div>
        </template>
      </div>
    </section>

    <section class="workspace-sidebar-section">
      <div class="workspace-sidebar-section-kicker">
        {{ t("overview.session.title") }}
      </div>
      <div class="workspace-sidebar-pref-list">
        <!-- VNC 会话选项：写回 profile，VncDesktopPane 监听变化实时作用于 RFB 实例 -->
        <template v-if="isVnc">
          <div class="workspace-sidebar-pref-row">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.vnc.viewOnly")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.vnc.viewOnlyHint")
              }}</span>
            </div>
            <UiSwitch
              :model-value="activeConnection?.vncViewOnly === true"
              @update:model-value="persistProfileField('vncViewOnly', $event)"
            />
          </div>

          <div class="workspace-sidebar-pref-row">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.vnc.clipboardSync")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.vnc.clipboardSyncHint")
              }}</span>
            </div>
            <UiSwitch
              :model-value="activeConnection?.vncClipboardSync !== false"
              @update:model-value="persistProfileField('vncClipboardSync', $event)"
            />
          </div>

          <div class="workspace-sidebar-pref-row workspace-sidebar-pref-row-stack">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.vnc.scaleMode")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.vnc.scaleModeHint")
              }}</span>
            </div>
            <UiSelect
              :model-value="activeConnection?.vncScaleMode || 'fit'"
              :options="scaleModeOptions"
              @update:model-value="persistProfileField('vncScaleMode', String($event))"
            />
          </div>
        </template>

        <!-- RDP 会话选项：写回 profile，RdpDesktopPane 监听变化实时生效
             （后端 cliprdr 剪贴板通道与 Display Control DVC 始终注册，
             缩放/剪贴板/动态分辨率开关为纯前端门控，随改随生效无需重连） -->
        <template v-if="isRdp">
          <div class="workspace-sidebar-pref-row">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.rdp.clipboardSync")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.rdp.clipboardSyncHint")
              }}</span>
            </div>
            <UiSwitch
              :model-value="activeConnection?.rdpClipboardSync !== false"
              @update:model-value="persistProfileField('rdpClipboardSync', $event)"
            />
          </div>

          <div class="workspace-sidebar-pref-row">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.rdp.resizeSession")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.rdp.resizeSessionHint")
              }}</span>
            </div>
            <UiSwitch
              :model-value="activeConnection?.rdpResizeSession === true"
              @update:model-value="persistProfileField('rdpResizeSession', $event)"
            />
          </div>

          <div class="workspace-sidebar-pref-row workspace-sidebar-pref-row-stack">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.rdp.scaleMode")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.rdp.scaleModeHint")
              }}</span>
            </div>
            <UiSelect
              :model-value="activeConnection?.rdpScaleMode || 'fit'"
              :options="scaleModeOptions"
              @update:model-value="persistProfileField('rdpScaleMode', String($event))"
            />
          </div>
        </template>

        <template v-if="!isDesktop">
          <div class="workspace-sidebar-pref-row">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("overview.session.toggleHighlight")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.fields.highlightEnabledHint")
              }}</span>
            </div>
            <UiSwitch
              :model-value="activeConnection?.terminalHighlightEnabled !== false"
              @update:model-value="persistProfileField('terminalHighlightEnabled', $event)"
            />
          </div>

          <div class="workspace-sidebar-pref-row">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.fields.morePromptCleanup")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.fields.morePromptCleanupHint")
              }}</span>
            </div>
            <UiSwitch
              :model-value="activeConnection?.terminalMorePromptCleanup === true"
              @update:model-value="persistProfileField('terminalMorePromptCleanup', $event)"
            />
          </div>

          <div
            v-if="isSsh"
            class="workspace-sidebar-pref-row"
          >
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.fields.runtimeMetrics")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.fields.runtimeMetricsHint")
              }}</span>
            </div>
            <UiSwitch
              :model-value="activeConnection?.runtimeMetrics !== false"
              @update:model-value="handleRuntimeMetricsChange($event)"
            />
          </div>

          <div class="workspace-sidebar-pref-row workspace-sidebar-pref-row-stack">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.fields.terminalType")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.fields.terminalTypeHint")
              }}</span>
            </div>
            <UiSelect
              :model-value="terminalType"
              :options="TERMINAL_TYPE_OPTIONS"
              @update:model-value="persistProfileField('terminalType', String($event))"
            />
          </div>

          <div class="workspace-sidebar-pref-row workspace-sidebar-pref-row-stack">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.fields.encoding")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.fields.encodingHint")
              }}</span>
            </div>
            <UiSelect
              :model-value="encoding"
              :options="encodingOptions"
              @update:model-value="handleEncodingChange($event)"
            />
          </div>

          <div class="workspace-sidebar-pref-row workspace-sidebar-pref-row-stack">
            <div class="workspace-sidebar-pref-text">
              <span class="workspace-sidebar-pref-label">{{
                t("connectionDialog.fields.backspaceSends")
              }}</span>
              <span class="workspace-sidebar-pref-hint">{{
                t("connectionDialog.fields.backspaceSendsHint")
              }}</span>
            </div>
            <UiSelect
              :model-value="backspaceSends"
              :options="BACKSPACE_SENDS_OPTIONS"
              @update:model-value="handleBackspaceChange($event)"
            />
          </div>
        </template>
      </div>
    </section>
  </div>
</template>
