import type {
  ConnectionListItemPatch,
  ConnectionProfile,
  ConnectionProfileDetails,
  ConnectionProfileOptions,
} from "../stores/connectionTypes.ts";

const CONNECTION_OPTION_FIELDS = [
  "terminalType",
  "encoding",
  "backspaceSends",
  "telnetEnterSends",
  "sshAllowLegacyAlgorithms",
  "realtimeEncodingDetection",
  "terminalHighlightEnabled",
  "terminalMorePromptCleanup",
  "runtimeMetrics",
] as const satisfies readonly (keyof ConnectionProfileOptions)[];

// VNC/RDP 会话开关存放在 profile.details 而非 options；映射表同时充当类型键来源。
const VNC_DETAIL_FIELDS = {
  vncViewOnly: "viewOnly",
  vncShared: "shared",
  vncQuality: "quality",
  vncCompression: "compression",
  vncScaleMode: "scaleMode",
  vncClipboardSync: "clipboardSync",
  vncResizeSession: "resizeSession",
} as const satisfies Record<string, keyof ConnectionProfileDetails>;

const RDP_DETAIL_FIELDS = {
  rdpDomain: "domain",
  rdpScaleMode: "scaleMode",
  rdpClipboardSync: "clipboardSync",
  rdpResizeSession: "resizeSession",
} as const satisfies Record<string, keyof ConnectionProfileDetails>;

export type ConnectionOptionPatchKey =
  | (typeof CONNECTION_OPTION_FIELDS)[number]
  | keyof typeof VNC_DETAIL_FIELDS
  | keyof typeof RDP_DETAIL_FIELDS;

const OPTION_FIELD_SET: ReadonlySet<string> = new Set(CONNECTION_OPTION_FIELDS);
const DETAIL_FIELD_MAP: ReadonlyMap<string, keyof ConnectionProfileDetails> = new Map<
  string,
  keyof ConnectionProfileDetails
>([...Object.entries(VNC_DETAIL_FIELDS), ...Object.entries(RDP_DETAIL_FIELDS)]);

export function mergeConnectionProfileOptions<
  T extends { options?: ConnectionProfileOptions; details?: Record<string, unknown> | null },
>(profile: T, patch: ConnectionListItemPatch | null | undefined): T & ConnectionProfile {
  const nextOptions: Record<string, unknown> = { ...(profile.options || {}) };
  let nextDetails: Record<string, unknown> | null = profile.details || null;
  for (const [field, value] of Object.entries(patch || {})) {
    const detailField = DETAIL_FIELD_MAP.get(field);
    if (detailField && nextDetails && typeof nextDetails === "object") {
      // 同一补丁命中多个 details 字段时只克隆一次，避免逐字段累积临时对象。
      if (nextDetails === profile.details) nextDetails = { ...nextDetails };
      if (value === undefined) delete nextDetails[detailField];
      else nextDetails[detailField] = value;
      continue;
    }
    if (!OPTION_FIELD_SET.has(field)) continue;
    if (value === undefined) delete nextOptions[field];
    else nextOptions[field] = value;
  }
  return {
    ...profile,
    options: nextOptions,
    ...(nextDetails ? { details: nextDetails } : {}),
  } as T & ConnectionProfile;
}
