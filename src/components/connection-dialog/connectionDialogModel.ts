import {
  CONNECTION_PROTOCOL,
  CONNECTION_PROTOCOLS,
  isRdpProtocol,
  isSerialProtocol,
  isSshProtocol,
  isTelnetProtocol,
  isVncProtocol,
  normalizeConnectionProtocol,
  requiresHostKeyVerification,
} from "../../utils/connectionProtocols.ts";
import {
  BACKSPACE_SENDS,
  DEFAULT_TERMINAL_ENCODING,
  DEFAULT_TERMINAL_TYPE,
  TELNET_ENTER_SENDS,
} from "../../utils/terminalSessionOptions.ts";
import type { Credential } from "../../services/credentials.ts";
import type {
  ConnectionProfileDetails,
  ConnectionProfileOptions,
} from "../../stores/connectionTypes.ts";
import { normalizeJumpHost } from "./jumpHosts.ts";
import type { JumpHostDraft, JumpHostInput } from "./jumpHosts.ts";

export type ConnectionProtocol = "ssh" | "telnet" | "serial" | "vnc" | "rdp";

// 弹窗内各协议草稿共用同一表单状态；非当前协议的字段保留默认值但不参与该协议序列化。
export interface ConnectionDialogForm {
  name: string;
  terminalHighlightEnabled: boolean;
  terminalType: string;
  encoding: string;
  backspaceSends: string;
  telnetEnterSends: string;
  sshAllowLegacyAlgorithms: boolean;
  terminalMorePromptCleanup: boolean;
  runtimeMetrics: boolean;
  host: string;
  port: string | number;
  user: string;
  password: string;
  privateKey: string;
  keyPassphrase: string;
  authMethod: string;
  savedCredentialId: string;
  jumpHosts: JumpHostDraft[];
  serialPort: string;
  baudRate: string | number;
  dataBits: string | number;
  flowControl: string;
  parity: string;
  stopBits: string | number;
  serialQuickAutoBaud: boolean;
  viewOnly: boolean;
  shared: boolean;
  quality: string | number;
  compression: string | number;
  scaleMode: string;
  clipboardSync: boolean;
  resizeSession: boolean;
  domain: string;
}

export type PasswordCredentialForm = Pick<
  ConnectionDialogForm,
  "user" | "password" | "authMethod" | "savedCredentialId"
>;

export type ConnectionFieldErrors = Record<string, string | undefined>;

export type ConnectionProtocolDrafts = Record<ConnectionProtocol, ConnectionDialogForm>;

export interface ConnectionProfileDetailsInput {
  protocol?: string;
  authMethod?: string;
  savedCredentialId?: string;
  jumpHosts?: readonly JumpHostInput[] | null;
  baudRate?: string | number | null;
  serialQuickAutoBaud?: boolean;
  dataBits?: number;
  flowControl?: string;
  parity?: string;
  stopBits?: number;
  viewOnly?: boolean;
  shared?: boolean;
  quality?: number;
  compression?: number;
  scaleMode?: string;
  clipboardSync?: boolean;
  resizeSession?: boolean;
  domain?: string;
}

// 测试与列表项回退可能只提供部分字段，因此构造草稿按可选输入读取。
export interface ConnectionProfileInput {
  id?: string;
  protocol?: string;
  name?: string | null;
  host?: string | null;
  port?: string | number | null;
  user?: string | null;
  password?: string | null;
  options?: ConnectionProfileOptions | null;
  details?: ConnectionProfileDetailsInput | null;
}

export interface SerializedJumpHostHop {
  connectionId?: string;
  host: string;
  port?: string;
  user?: string;
  authMethod?: string;
  savedCredentialId?: string;
  password?: string;
  privateKey?: string;
  keyPassphrase?: string;
}

export type BuiltConnectionProfile = {
  id: string;
  protocol: string;
  name: string;
  options: ConnectionProfileOptions;
  password?: string;
  clearPassword: boolean;
  host: string;
  port: string;
  user: string;
  details: Omit<ConnectionProfileDetails, "jumpHosts"> & {
    jumpHosts?: SerializedJumpHostHop[];
  };
};

export interface BuildConnectionProfileInput {
  id: string;
  protocol: ConnectionProtocol;
  form: Partial<ConnectionDialogForm>;
  savedCredentialId?: string;
}

const PROTOCOL_PORT_DEFAULTS = {
  ssh: 22,
  telnet: 23,
  serial: null,
  vnc: 5900,
  rdp: 3389,
} as const;

export function toConnectionProtocol(value: unknown): ConnectionProtocol {
  switch (normalizeConnectionProtocol(value)) {
    case "telnet":
      return "telnet";
    case "serial":
      return "serial";
    case "vnc":
      return "vnc";
    case "rdp":
      return "rdp";
    default:
      return CONNECTION_PROTOCOL.SSH;
  }
}

function enabledOrDefault(value: unknown, fallback = true): boolean {
  if (value === undefined || value === null) return fallback;
  return value !== false;
}

function defaultTerminalHighlightEnabled(
  profile: ConnectionProfileInput | null | undefined,
  protocol: string,
): boolean {
  const value = profile?.options?.terminalHighlightEnabled;
  if (value !== undefined && value !== null) {
    return value !== false;
  }
  return requiresHostKeyVerification(protocol) ? false : true;
}

function defaultBackspaceSends(): string {
  return BACKSPACE_SENDS.BS;
}

// 历史 profile 可能存着已移除的 "AUTO" 等值：只有显式 DEL 是有效覆盖，
// 其余一律归一到默认 BS。
function normalizeBackspaceSends(value: unknown): string {
  return value === BACKSPACE_SENDS.DEL ? BACKSPACE_SENDS.DEL : defaultBackspaceSends();
}

// 与退格键同理：只有显式 CR LF 是有效覆盖，其余（含历史未知值）归一到默认 CR。
function normalizeTelnetEnterSends(value: unknown): string {
  return value === TELNET_ENTER_SENDS.CRLF ? TELNET_ENTER_SENDS.CRLF : TELNET_ENTER_SENDS.CR;
}

function commonDraftFromProfile(
  profile: ConnectionProfileInput | null | undefined,
  protocol: string,
) {
  const options = profile?.options ?? {};
  return {
    name: profile?.name ?? "",
    terminalHighlightEnabled: defaultTerminalHighlightEnabled(profile, protocol),
    terminalType: options.terminalType || DEFAULT_TERMINAL_TYPE,
    encoding: options.encoding || DEFAULT_TERMINAL_ENCODING,
    backspaceSends: normalizeBackspaceSends(options.backspaceSends),
    telnetEnterSends: normalizeTelnetEnterSends(options.telnetEnterSends),
    sshAllowLegacyAlgorithms: options.sshAllowLegacyAlgorithms === true,
    terminalMorePromptCleanup: options.terminalMorePromptCleanup === true,
    runtimeMetrics: options.runtimeMetrics !== false,
  };
}

function baseDraftFromProfile(
  profile: ConnectionProfileInput | null | undefined,
  protocol: string,
): ConnectionDialogForm {
  const details = profileDetails(profile);
  return {
    ...commonDraftFromProfile(profile, protocol),
    host: profile?.host ?? "",
    port: PROTOCOL_PORT_DEFAULTS.ssh,
    user: profile?.user ?? "",
    password: profile?.password ?? "",
    privateKey: "",
    keyPassphrase: "",
    authMethod: details.authMethod || "password",
    savedCredentialId: details.savedCredentialId || "",
    jumpHosts: [],
    serialPort: "auto",
    baudRate: "auto",
    dataBits: 8,
    flowControl: "none",
    parity: "none",
    stopBits: 1,
    serialQuickAutoBaud: true,
    viewOnly: false,
    shared: true,
    quality: 6,
    compression: 2,
    scaleMode: "fit",
    clipboardSync: true,
    resizeSession: false,
    domain: "",
  };
}

function profileDetails(profile: ConnectionProfileInput | null | undefined) {
  const details = profile?.details ?? {};
  // 后端将带标签联合类型序列化为 { protocol, ...fields }，
  // 这里剥掉 protocol 后直接返回字段，便于调用方读取 authMethod 等。
  const { protocol: _protocol, ...fields } = details;
  return fields;
}

// 非数字端口（Number("abc") 为 NaN）不能序列化成 "NaN"，回退为缺省端口语义
function serializeOptionalPort(value: string | number | undefined): string | undefined {
  if (!value) return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? String(numeric) : undefined;
}

// 连接弹窗与跳板主机编辑器共用的凭证下拉选项，格式为“名称 · 类型”。
export function toCredentialOptions(
  credentials: readonly Credential[],
  t: (key: string) => string,
) {
  return credentials.map((credential) => ({
    label: `${credential.name} · ${t(`credentials.credTypes.${credential.credType}`)}`,
    value: credential.id,
  }));
}

export function createProtocolDraft(
  protocol: string,
  profile: ConnectionProfileInput | null = null,
): ConnectionDialogForm {
  const normalizedProtocol = normalizeConnectionProtocol(protocol);
  const base = baseDraftFromProfile(profile, normalizedProtocol);
  const details = profileDetails(profile);

  if (isSerialProtocol(normalizedProtocol)) {
    return {
      ...base,
      serialPort: String(profile?.port || profile?.host || "auto"),
      baudRate: details.baudRate ?? "auto",
      dataBits: details.dataBits ?? 8,
      flowControl: details.flowControl || "none",
      parity: details.parity || "none",
      stopBits: details.stopBits ?? 1,
      serialQuickAutoBaud: enabledOrDefault(details.serialQuickAutoBaud),
    };
  }

  if (isTelnetProtocol(normalizedProtocol)) {
    return {
      ...base,
      port: profile?.port ?? PROTOCOL_PORT_DEFAULTS.telnet,
    };
  }

  if (isVncProtocol(normalizedProtocol)) {
    return {
      ...base,
      port: profile?.port ?? PROTOCOL_PORT_DEFAULTS.vnc,
      viewOnly: details.viewOnly === true,
      shared: details.shared !== false,
      quality: details.quality ?? 6,
      compression: details.compression ?? 2,
      scaleMode: details.scaleMode || "fit",
      clipboardSync: details.clipboardSync !== false,
      resizeSession: details.resizeSession === true,
    };
  }

  if (isRdpProtocol(normalizedProtocol)) {
    return {
      ...base,
      port: profile?.port ?? PROTOCOL_PORT_DEFAULTS.rdp,
      domain: details.domain || "",
      scaleMode: details.scaleMode || "fit",
      clipboardSync: details.clipboardSync !== false,
      resizeSession: details.resizeSession === true,
    };
  }

  return {
    ...base,
    port: profile?.port ?? PROTOCOL_PORT_DEFAULTS.ssh,
    jumpHosts:
      Array.isArray(details.jumpHosts) && details.jumpHosts.length
        ? details.jumpHosts.map((hop) => normalizeJumpHost(hop))
        : [],
  };
}

export function resetProtocolDrafts(
  drafts: ConnectionProtocolDrafts,
  profile: ConnectionProfileInput | null = null,
): ConnectionProtocol {
  CONNECTION_PROTOCOLS.forEach((protocol) => {
    const key = toConnectionProtocol(protocol);
    Object.assign(drafts[key], createProtocolDraft(key));
  });

  if (profile) {
    const protocol = toConnectionProtocol(profile.protocol);
    Object.assign(drafts[protocol], createProtocolDraft(protocol, profile));
    return protocol;
  }

  return CONNECTION_PROTOCOL.SSH;
}

export function buildConnectionProfile({
  id,
  protocol,
  form,
  savedCredentialId,
}: BuildConnectionProfileInput): BuiltConnectionProfile {
  const encodingValue =
    form.encoding === DEFAULT_TERMINAL_ENCODING ? undefined : form.encoding || undefined;
  const defaultBackspace = defaultBackspaceSends();
  const options: ConnectionProfileOptions = {
    terminalType: form.terminalType || undefined,
    encoding: encodingValue,
    backspaceSends:
      form.backspaceSends === defaultBackspace ? undefined : form.backspaceSends || undefined,
    // 仅 telnet 会话消费；默认值（CR）不落库，profile 只保存显式 CR LF 覆盖。
    telnetEnterSends:
      form.telnetEnterSends === TELNET_ENTER_SENDS.CRLF ? TELNET_ENTER_SENDS.CRLF : undefined,
    sshAllowLegacyAlgorithms:
      isSshProtocol(protocol) && form.sshAllowLegacyAlgorithms === true ? true : undefined,
    terminalHighlightEnabled: form.terminalHighlightEnabled,
    terminalMorePromptCleanup: form.terminalMorePromptCleanup === true ? true : undefined,
    runtimeMetrics: form.runtimeMetrics === false ? false : undefined,
  };
  const password =
    savedCredentialId || form.authMethod === "key" ? undefined : form.password || undefined;
  const commonProfile = {
    id,
    protocol,
    name: (form.name ?? "").trim(),
    options,
    password,
    clearPassword: !password,
  };

  if (isSerialProtocol(protocol)) {
    const serialPort = form.serialPort || "";
    return {
      ...commonProfile,
      // 串口 wire 契约：host/port 同时写入串口名，auto 时 host 置空供后端区分自动选择。
      port: serialPort,
      host: serialPort === "auto" ? "" : serialPort,
      user: form.user?.trim() ?? "",
      details: {
        protocol,
        authMethod: "password",
        savedCredentialId: savedCredentialId || undefined,
        baudRate: form.baudRate === "auto" ? "auto" : Number(form.baudRate),
        dataBits: Number(form.dataBits),
        flowControl: form.flowControl,
        parity: form.parity,
        stopBits: Number(form.stopBits),
        serialQuickAutoBaud: form.serialQuickAutoBaud !== false,
      },
    };
  }

  if (isTelnetProtocol(protocol)) {
    return {
      ...commonProfile,
      host: (form.host ?? "").trim(),
      port: String(Number(form.port)),
      user: form.user?.trim() ?? "",
      details: {
        protocol,
        authMethod: "password",
        savedCredentialId: savedCredentialId || undefined,
      },
    };
  }

  if (isVncProtocol(protocol)) {
    return {
      ...commonProfile,
      host: (form.host ?? "").trim(),
      port: String(Number(form.port)),
      user: form.user?.trim() ?? "",
      details: {
        protocol,
        authMethod: "password",
        savedCredentialId: savedCredentialId || undefined,
        viewOnly: form.viewOnly === true,
        shared: form.shared !== false,
        quality: Number(form.quality),
        compression: Number(form.compression),
        scaleMode: form.scaleMode || "fit",
        clipboardSync: form.clipboardSync !== false,
        resizeSession: form.resizeSession === true,
      },
    };
  }

  if (isRdpProtocol(protocol)) {
    const domain = form.domain?.trim() || "";
    return {
      ...commonProfile,
      host: (form.host ?? "").trim(),
      port: String(Number(form.port)),
      user: form.user?.trim() ?? "",
      details: {
        protocol,
        authMethod: "password",
        savedCredentialId: savedCredentialId || undefined,
        // 域可选项：空值不写 details，避免后端反序列化出空串参与认证。
        ...(domain ? { domain } : {}),
        scaleMode: form.scaleMode || "fit",
        clipboardSync: form.clipboardSync !== false,
        resizeSession: form.resizeSession === true,
      },
    };
  }

  return {
    ...commonProfile,
    host: (form.host ?? "").trim(),
    port: String(Number(form.port)),
    user: (form.user ?? "").trim(),
    // 密钥模式下不保留连接级密码，避免 SSH 解析时密码优先于密钥。
    details: {
      protocol,
      authMethod: form.authMethod,
      savedCredentialId: savedCredentialId || undefined,
      jumpHosts: Array.isArray(form.jumpHosts)
        ? form.jumpHosts
            .map((hop): SerializedJumpHostHop => {
              const source = hop.source || (hop.connectionId ? "connection" : "manual");
              if (source === "connection") {
                return {
                  connectionId: hop.connectionId?.trim() || undefined,
                  host: "",
                };
              }
              return {
                host: hop.host?.trim() || "",
                port: serializeOptionalPort(hop.port),
                user: hop.user?.trim() || undefined,
                authMethod: hop.authMethod || undefined,
                savedCredentialId: hop.savedCredentialId || undefined,
                // 跳板密码仅随连接保存（不进凭证库），原样透传（含空串）。
                password:
                  !hop.savedCredentialId && hop.authMethod !== "key" ? hop.password : undefined,
                privateKey:
                  !hop.savedCredentialId && hop.authMethod === "key" ? hop.privateKey : undefined,
                keyPassphrase:
                  !hop.savedCredentialId && hop.authMethod === "key"
                    ? hop.keyPassphrase || undefined
                    : undefined,
              };
            })
            .filter((hop) => hop.connectionId || hop.host)
        : undefined,
    },
  };
}
