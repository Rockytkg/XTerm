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
} from "../../utils/connectionProtocols.js";
import {
  BACKSPACE_SENDS,
  DEFAULT_TERMINAL_ENCODING,
  DEFAULT_TERMINAL_TYPE,
  TELNET_ENTER_SENDS,
} from "../../utils/terminalSessionOptions.js";

const PROTOCOL_PORT_DEFAULTS = {
  ssh: 22,
  telnet: 23,
  serial: null,
  vnc: 5900,
  rdp: 3389,
};

function enabledOrDefault(value, fallback = true) {
  if (value === undefined || value === null) return fallback;
  return value !== false;
}

function defaultTerminalHighlightEnabled(profile, protocol) {
  const value = profile?.options?.terminalHighlightEnabled;
  if (value !== undefined && value !== null) {
    return value !== false;
  }
  return requiresHostKeyVerification(protocol) ? false : true;
}

function defaultBackspaceSends() {
  return BACKSPACE_SENDS.BS;
}

// 历史 profile 可能存着已移除的 "AUTO" 等值：只有显式 DEL 是有效覆盖，
// 其余一律归一到默认 BS。
function normalizeBackspaceSends(value) {
  return value === BACKSPACE_SENDS.DEL ? BACKSPACE_SENDS.DEL : defaultBackspaceSends();
}

// 与退格键同理：只有显式 CR LF 是有效覆盖，其余（含历史未知值）归一到默认 CR。
function normalizeTelnetEnterSends(value) {
  return value === TELNET_ENTER_SENDS.CRLF ? TELNET_ENTER_SENDS.CRLF : TELNET_ENTER_SENDS.CR;
}

function commonDraftFromProfile(profile, protocol) {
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

function profileDetails(profile) {
  const details = profile?.details ?? {};
  // The backend serializes the tagged union as { protocol, ...fields }.
  // We return the fields directly so callers can read authMethod, etc.
  const { protocol: _protocol, ...fields } = details;
  return fields;
}

function normalizeJumpHost(hop = {}) {
  const connectionId = hop?.connectionId?.trim?.() || "";
  return {
    source: hop?.source || (connectionId ? "connection" : "manual"),
    connectionId,
    host: hop?.host?.trim?.() || "",
    port: hop?.port ? String(hop.port).trim() : "",
    user: hop?.user?.trim?.() || "",
    authMethod: hop?.authMethod || "password",
    savedCredentialId: hop?.savedCredentialId || "",
    password: hop?.password ?? "",
    privateKey: hop?.privateKey ?? "",
    keyPassphrase: hop?.keyPassphrase ?? "",
  };
}

// 非数字端口（Number("abc") 为 NaN）不能序列化成 "NaN"，回退为缺省端口语义
function serializeOptionalPort(value) {
  if (!value) return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? String(numeric) : undefined;
}

// Shared "name · type" options for saved-credential pickers across the
// connection dialog and the jump-host editor.
export function toCredentialOptions(credentials, t) {
  return credentials.map((credential) => ({
    label: `${credential.name} · ${t(`credentials.credTypes.${credential.credType}`)}`,
    value: credential.id,
  }));
}

export function createProtocolDraft(protocol, profile = null) {
  const normalizedProtocol = normalizeConnectionProtocol(protocol);
  const common = commonDraftFromProfile(profile, normalizedProtocol);
  const details = profileDetails(profile);

  if (isSerialProtocol(normalizedProtocol)) {
    return {
      ...common,
      user: profile?.user ?? "",
      password: profile?.password ?? "",
      authMethod: details.authMethod || "password",
      savedCredentialId: details.savedCredentialId || "",
      serialPort: profile?.port || profile?.host || "auto",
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
      ...common,
      host: profile?.host ?? "",
      port: profile?.port ?? PROTOCOL_PORT_DEFAULTS.telnet,
      user: profile?.user ?? "",
      password: profile?.password ?? "",
      authMethod: details.authMethod || "password",
      savedCredentialId: details.savedCredentialId || "",
    };
  }

  if (isVncProtocol(normalizedProtocol)) {
    return {
      ...common,
      host: profile?.host ?? "",
      port: profile?.port ?? PROTOCOL_PORT_DEFAULTS.vnc,
      user: profile?.user ?? "",
      password: profile?.password ?? "",
      authMethod: details.authMethod || "password",
      savedCredentialId: details.savedCredentialId || "",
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
      ...common,
      host: profile?.host ?? "",
      port: profile?.port ?? PROTOCOL_PORT_DEFAULTS.rdp,
      user: profile?.user ?? "",
      password: profile?.password ?? "",
      authMethod: details.authMethod || "password",
      savedCredentialId: details.savedCredentialId || "",
      domain: details.domain || "",
      scaleMode: details.scaleMode || "fit",
      clipboardSync: details.clipboardSync !== false,
      resizeSession: details.resizeSession === true,
    };
  }

  return {
    ...common,
    host: profile?.host ?? "",
    port: profile?.port ?? PROTOCOL_PORT_DEFAULTS.ssh,
    user: profile?.user ?? "",
    password: profile?.password ?? "",
    privateKey: "",
    keyPassphrase: "",
    authMethod: details.authMethod || "password",
    savedCredentialId: details.savedCredentialId || "",
    jumpHosts:
      Array.isArray(details.jumpHosts) && details.jumpHosts.length
        ? details.jumpHosts.map((hop) => normalizeJumpHost(hop))
        : [],
  };
}

export function resetProtocolDrafts(drafts, profile = null) {
  CONNECTION_PROTOCOLS.forEach((protocol) => {
    Object.assign(drafts[protocol], createProtocolDraft(protocol));
  });

  if (profile) {
    const protocol = normalizeConnectionProtocol(profile.protocol);
    Object.assign(drafts[protocol], createProtocolDraft(protocol, profile));
    return protocol;
  }

  return CONNECTION_PROTOCOL.SSH;
}

export function buildConnectionProfile({ id, protocol, form, savedCredentialId }) {
  const encodingValue =
    form.encoding === DEFAULT_TERMINAL_ENCODING ? undefined : form.encoding || undefined;
  const defaultBackspace = defaultBackspaceSends();
  const options = {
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
    name: form.name.trim(),
    options,
    password,
    clearPassword: !password,
  };

  if (isSerialProtocol(protocol)) {
    return {
      ...commonProfile,
      port: form.serialPort,
      host: form.serialPort === "auto" ? "" : form.serialPort,
      user: form.user?.trim?.() ?? "",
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
      host: form.host.trim(),
      port: String(Number(form.port)),
      user: form.user?.trim?.() ?? "",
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
      host: form.host.trim(),
      port: String(Number(form.port)),
      user: form.user?.trim?.() ?? "",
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
    const domain = form.domain?.trim?.() || "";
    return {
      ...commonProfile,
      host: form.host.trim(),
      port: String(Number(form.port)),
      user: form.user?.trim?.() ?? "",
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
    host: form.host.trim(),
    port: String(Number(form.port)),
    user: form.user.trim(),
    // 密钥模式下不保留连接级密码，避免 SSH 解析时密码优先于密钥。
    details: {
      protocol,
      authMethod: form.authMethod,
      savedCredentialId: savedCredentialId || undefined,
      jumpHosts: Array.isArray(form.jumpHosts)
        ? form.jumpHosts
            .map((hop) => {
              const source = hop.source || (hop.connectionId ? "connection" : "manual");
              if (source === "connection") {
                return {
                  connectionId: hop.connectionId?.trim?.() || undefined,
                  host: "",
                };
              }
              return {
                host: hop.host?.trim?.() || "",
                port: serializeOptionalPort(hop.port),
                user: hop.user?.trim?.() || undefined,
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
