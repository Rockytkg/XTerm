import type { ConnectionState } from "./connectionStateMachine.ts";

export type ConnectionCapabilities = {
  shell: boolean;
  exec: boolean;
  subsystem: boolean;
  sftp: boolean;
  metrics: boolean;
  resize: boolean;
  encodingDetection: boolean;
  serialSignals: boolean;
  rawOutput: boolean;
  serialBaudDetection: boolean;
  video: boolean;
};

export type JumpHostHop = {
  privateKey?: string;
  keyPassphrase?: string;
  source?: string;
  host: string;
  port?: string | number;
  user?: string;
  authMethod?: string;
  savedCredentialId?: string;
  password?: string;
};

export type ConnectionProfileOptions = {
  terminalType?: string;
  encoding?: string;
  backspaceSends?: string;
  telnetEnterSends?: string;
  sshAllowLegacyAlgorithms?: boolean;
  realtimeEncodingDetection?: boolean;
  terminalHighlightEnabled?: boolean;
  terminalMorePromptCleanup?: boolean;
  runtimeMetrics?: boolean;
  passwordPromptDismissed?: boolean;
  [key: string]: unknown;
};

export type ConnectionProfileDetails = {
  protocol: string;
  authMethod?: string;
  savedCredentialId?: string;
  jumpHosts?: JumpHostHop[];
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
  [key: string]: unknown;
};

// 对应后端 connection_get 返回的完整 ConnectionProfile（含明文密码一次性下发）。
export type ConnectionProfile = {
  id: string;
  protocol: string;
  name: string;
  host: string;
  user: string;
  port?: string | null;
  options: ConnectionProfileOptions;
  details: ConnectionProfileDetails;
  password?: string | null;
  clearPassword?: boolean;
};

// 对应后端 workspace_bootstrap 的 ConnectionListItem：options 与协议 details 已拍平到顶层。
export type ConnectionListItem = {
  id: string;
  name: string;
  protocol: string;
  host: string;
  user: string;
  port?: string | null;
  baudRate?: string | null;
  authMethod?: string | null;
  savedCredentialId?: string | null;
  passwordSet?: boolean;
  passwordPromptDismissed?: boolean | null;
  realtimeEncodingDetection?: boolean;
  terminalHighlightEnabled?: boolean;
  serialQuickAutoBaud?: boolean;
  dataBits?: number;
  flowControl?: string;
  parity?: string;
  stopBits?: number;
  jumpHosts?: JumpHostHop[];
  terminalType?: string;
  encoding?: string;
  backspaceSends?: string;
  telnetEnterSends?: string;
  sshAllowLegacyAlgorithms?: boolean;
  terminalMorePromptCleanup?: boolean;
  runtimeMetrics?: boolean;
  vncViewOnly?: boolean;
  vncShared?: boolean;
  vncQuality?: number;
  vncCompression?: number;
  vncScaleMode?: string;
  vncClipboardSync?: boolean;
  vncResizeSession?: boolean;
  rdpDomain?: string;
  rdpScaleMode?: string;
  rdpClipboardSync?: boolean;
  rdpResizeSession?: boolean;
};

export type CatalogConnection = ConnectionListItem & {
  source: string;
  external: boolean;
};

// 会话开关补丁：同时接受列表项的拍平字段与部分原始字段，由 mergeConnectionProfileOptions 白名单映射。
export type ConnectionListItemPatch = Partial<ConnectionListItem> & Record<string, unknown>;

export type SessionChannelLease = {
  sessionId: string;
  channelId: number;
  subscriptionId?: string | null;
  [key: string]: unknown;
};

export type VncBridge = {
  url?: string;
  desktopName?: string;
  port?: number;
  width?: number;
  height?: number;
  authPassthrough?: boolean;
  [key: string]: unknown;
};

export type RdpBridge = {
  url?: string;
  desktopName?: string;
  width?: number;
  height?: number;
  [key: string]: unknown;
};

export type RuntimeMetrics = Record<string, unknown>;

export type SessionFinalOutput = {
  sessionId: string;
  data?: string;
  dataBase64?: string;
  startOffset?: number;
  endOffset?: number;
  [key: string]: unknown;
};

export type OpenConnectionResponse = {
  sessionId?: string;
  status?: string;
  awaiting?: string | null;
  capabilities?: Partial<ConnectionCapabilities> | null;
  vncBridge?: VncBridge | null;
  rdpBridge?: RdpBridge | null;
  baudRate?: string | number | null;
  serialPort?: string;
  confirmed?: boolean;
  [key: string]: unknown;
};

// 前端会话实例（tab 维度）：只存前端稳定字段；后端会话 id 唯一权威在 sessionRegistry。
export type SessionInstance = {
  // 前端会话 id（tab key）。
  readonly id: string;
  // 所属连接配置 id（对应 ConnectionListItem.id）。
  readonly connectionId: string;
  readonly createdAt: number;
  readonly terminalKey: string;
};

// projectSession 投影给视图模型的会话对象：id 是前端会话 id，connectionId 是连接配置 id，
// sessionId 是绑定的后端会话 id（未绑定时为空串）。
export type ProjectedSession = Omit<ConnectionListItem, "id"> & {
  id: string;
  connectionId: string;
  sessionId: string;
  terminalKey: string;
  readonly connectionState: ConnectionState;
  readonly capabilities: ConnectionCapabilities;
  readonly status: string;
  [key: string]: unknown;
};
