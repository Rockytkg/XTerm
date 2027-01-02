import { createCredential, loadCredentials, updateCredential } from "../services/credentials.ts";
import { loadCredentialContext } from "../services/credentialContext.ts";
import { authenticateBackendConnection } from "../services/terminalSessions.ts";
import { createConnectionProfileWriter } from "../services/connectionProfileWriter.ts";
import type { ConnectionProfileWriter } from "../services/connectionProfileWriter.ts";
import { createLogger } from "../utils/logger.ts";
import {
  buildCredentialTypeChangeImpact,
  CREDENTIAL_TYPE_CHANGE_ACTION,
} from "../utils/credentialTypeChange.ts";
import { CONNECTION_EVENT } from "./connectionStateMachine.ts";
import type { ConnectionErrorInfo, ConnectionEvent } from "./connectionStateMachine.ts";
import { isCredentialPromptError } from "./sshCredentialPromptController.ts";
import type {
  CredentialPromptContext,
  SshCredentialInput,
  SshCredentialPrompt,
  SshCredentialPromptController,
} from "./sshCredentialPromptController.ts";
import type { HostKeyPromptController } from "./hostKeyPromptController.ts";
import type {
  PasswordSavePromptController,
  ProvenCredential,
} from "./passwordSavePromptController.ts";
import type { ConnectionRuntime } from "./connectionRuntime.ts";
import type { TerminalSizeSource } from "./terminalGeometry.ts";
import { resolveTerminalGeometry } from "./terminalGeometry.ts";
import { formatConnectionError } from "../services/ipc/errors.ts";
import type {
  ConnectionListItem,
  ConnectionProfile,
  OpenConnectionResponse,
  SessionInstance,
} from "./connectionTypes.ts";

const logger = createLogger("frontend.workspace.ssh_flow");

type OpenAttemptContext = {
  attemptToken?: number | null;
  sessionId?: string;
};

type SshCredentialOverride = {
  authMethod: string;
  username?: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
};

export type PrepareOpenOptionsInput = {
  sessionId?: string;
  sshCredential?: SshCredentialOverride | Record<string, unknown>;
  vncPassword?: string;
  rdpPassword?: string;
  [key: string]: unknown;
};

function credentialNameFor(connection: ConnectionListItem, authMethod: string): string {
  const protocol = String(connection?.protocol || "ssh").toUpperCase();
  const base = connection?.name || connection?.host || protocol;
  return `${base} ${authMethod === "key" ? "key" : "password"}`;
}

function sshCredentialOverride(input: SshCredentialInput): SshCredentialOverride {
  if (input.authMethod === "key") {
    return {
      authMethod: input.authMethod || "password",
      username: input.username,
      privateKey: input.privateKey,
      passphrase: input.passphrase,
    };
  }
  return {
    authMethod: input.authMethod || "password",
    username: input.username,
    password: input.password,
  };
}

function credentialPayload(
  input: {
    authMethod?: string;
    password?: string | null;
    privateKey?: string;
    passphrase?: string;
  },
  name: string,
) {
  const method = input.authMethod || "password";
  return {
    credType: method,
    name,
    password: method === "password" ? input.password : undefined,
    privateKey: method === "key" ? input.privateKey : undefined,
    passphrase: method === "key" ? input.passphrase : undefined,
  };
}

async function credentialNameById(credentialId: string, fallback: string): Promise<string> {
  if (!credentialId) return fallback;
  try {
    const credentials: Array<{ id: string; name?: string }> = await loadCredentials();
    return credentials.find((credential) => credential.id === credentialId)?.name || fallback;
  } catch (error) {
    logger.warn("credential_prompt.metadata_lookup_failed", {
      credentialId,
      error: String(error),
    });
    return fallback;
  }
}

function resolvePersistence(input: SshCredentialInput, prompt: SshCredentialPrompt): string {
  if (prompt.saveAllowed === false) return "temporary";
  if (input.credentialPersistence === CREDENTIAL_TYPE_CHANGE_ACTION.CREATE_NEW) {
    return "createNew";
  }
  if (
    input.credentialPersistence === CREDENTIAL_TYPE_CHANGE_ACTION.UPDATE_EXISTING &&
    prompt.currentCredentialId
  ) {
    return "updateExisting";
  }
  return "temporary";
}

async function loadCredentialChangeContext(credentialId: string) {
  const context = await loadCredentialContext();
  const id = String(credentialId || "");
  return {
    credential: context.credentials.find((item: { id?: string }) => item.id === id),
    connections: context.connections,
    usages: context.usages.filter((usage: { credentialId?: string }) => usage.credentialId === id),
  };
}

function connectionPatchForCredential(
  profile: ConnectionProfile,
  input: { username?: string; authMethod?: string },
  credentialId: string,
): ConnectionProfile {
  return {
    ...profile,
    password: undefined,
    clearPassword: true,
    user: input.username ?? profile.user,
    details: {
      ...profile.details,
      protocol: profile.protocol,
      authMethod: input.authMethod || "password",
      savedCredentialId: credentialId,
    },
  };
}

function credentialRetryOptions(
  connection: ConnectionListItem,
  input: SshCredentialInput,
): Record<string, unknown> {
  if (connection.protocol === "vnc") return { vncPassword: input.password };
  if (connection.protocol === "rdp") return { rdpPassword: input.password };
  return { sshCredential: sshCredentialOverride(input) };
}

function eventTargetForPrompt(
  prompt: { sessionId?: string; connectionId?: string } | null | undefined,
): string {
  return prompt?.sessionId || prompt?.connectionId || "";
}

export function createSshConnectionFlow({
  activeTerminalSize,
  connectionRuntime,
  dispatchConnectionEvent,
  finishConnectionAttempt,
  getConnection,
  getSessionInstance,
  hostKeyPromptController,
  isExpectedCloseError,
  passwordSavePromptController,
  profileWriter: profileWriterOption,
  refreshConnectionList,
  reconnectSession,
  onAuthenticatedResponse,
  requestClose,
  sshCredentialPromptController,
}: {
  activeTerminalSize?: TerminalSizeSource;
  connectionRuntime: Pick<ConnectionRuntime, "isCurrent"> &
    Partial<Pick<ConnectionRuntime, "finish">>;
  dispatchConnectionEvent: (frontendSessionId: string, event: ConnectionEvent) => unknown;
  finishConnectionAttempt?: (frontendSessionId: string, attemptToken: number | null) => boolean;
  getConnection: (id: string) => ConnectionListItem | null | undefined;
  getSessionInstance?: (sessionId: string) => SessionInstance | null | undefined;
  hostKeyPromptController: HostKeyPromptController;
  isExpectedCloseError?: (error: unknown) => boolean;
  passwordSavePromptController?: PasswordSavePromptController;
  profileWriter?: ConnectionProfileWriter;
  refreshConnectionList: () => Promise<unknown> | unknown;
  reconnectSession: (sessionId: string, options?: Record<string, unknown>) => unknown;
  onAuthenticatedResponse?: (
    connectionId: string,
    response: OpenConnectionResponse | null | undefined,
    context: OpenAttemptContext,
  ) => void;
  requestClose?: (connectionId: string, options: { openRequestId: string }) => Promise<unknown>;
  sshCredentialPromptController?: SshCredentialPromptController;
}) {
  const pendingCredentials = new Map<string, SshCredentialOverride | Record<string, unknown>>();
  // 凭证弹窗"临时使用"输入的候选材料（sessionId → 归一化凭证）。
  // 只有它参与的连接成功后才算被验证（转正为保存询问的对象），
  // 失败或会话销毁时随本次尝试一并丢弃，绝不把未验证的材料递给用户。
  const pendingProvenCredentials = new Map<string, ProvenCredential>();
  const profileWriter =
    profileWriterOption ??
    createConnectionProfileWriter({ refreshList: () => refreshConnectionList() });

  function promoteProvenCredential(
    connectionId: string,
    sessionId: string = connectionId,
  ): boolean {
    const candidate = pendingProvenCredentials.get(sessionId);
    pendingProvenCredentials.delete(sessionId);
    return (
      passwordSavePromptController?.maybePromptOnConnected(
        connectionId,
        sessionId,
        candidate ?? null,
      ) ?? false
    );
  }

  function frontendSessionIdFor(connectionId: string, context: OpenAttemptContext = {}): string {
    return context.sessionId || connectionId;
  }

  function prepareOpenOptions(
    connectionId: string,
    options: PrepareOpenOptionsInput = {},
  ): PrepareOpenOptionsInput {
    const frontendSessionId = frontendSessionIdFor(connectionId, options);
    if (options.sshCredential) {
      pendingCredentials.set(frontendSessionId, options.sshCredential);
      return { ...options, sshCredential: options.sshCredential };
    }
    pendingCredentials.delete(frontendSessionId);
    // 凭证覆盖的重连（sshCredential/vncPassword/rdpPassword）保留候选材料
    // 到成功转正；不带覆盖的新尝试说明它没被用上，作废，避免把从未验证
    // 成功的材料递给之后的保存询问。
    if (options.vncPassword === undefined && options.rdpPassword === undefined) {
      pendingProvenCredentials.delete(frontendSessionId);
    }
    return { ...options };
  }

  function clearConnection(connectionId: string, sessionId = ""): void {
    hostKeyPromptController.cancelPromptForConnection(connectionId, sessionId);
    sshCredentialPromptController?.cancelPromptForConnection(connectionId, sessionId);
    passwordSavePromptController?.cancelPromptForConnection(connectionId, sessionId);
    pendingProvenCredentials.delete(sessionId || connectionId);
    if (sessionId) pendingCredentials.delete(sessionId);
  }

  // 直连成功与 host-key 认证成功两条路径都必须汇聚到这里：新建连接首连
  // 必经 host-key 挑战，若认证成功路径不经过本函数，"是否保存到凭证管理"
  // 会在首次连接时漏弹、要到第二次连接才出现。
  function handleOpenResponse(
    connectionId: string,
    response: OpenConnectionResponse | null | undefined,
    context: OpenAttemptContext = {},
  ): void {
    const frontendSessionId = frontendSessionIdFor(connectionId, context);
    if (!connectionRuntime.isCurrent(frontendSessionId, context.attemptToken)) return;
    if (response?.awaiting !== "hostKeyChallenge") {
      pendingCredentials.delete(frontendSessionId);
    }
    // VNC 透传模式下 open 返回 connected 只代表回环桥就绪，RFB 认证尚未发生
    // （凭证由 noVNC 在前端应答）；保存询问改由 VNC 面板在 RFB connect 后
    // 由 sessionController.notifyVncAuthenticated 调 promoteProvenCredential 触发，
    // 避免在认证成败未知时提前弹出。
    if (response?.vncBridge?.authPassthrough) return;
    // 连接成功后询问是否把材料提升到凭证管理（未保存则每次都问）。
    if (response?.status === "connected" && !response?.awaiting) {
      promoteProvenCredential(connectionId, frontendSessionId);
    }
  }

  function handleOpenError(
    connectionId: string,
    error: unknown,
    context: OpenAttemptContext = {},
  ): boolean {
    const formatted = formatConnectionError(error);
    const frontendSessionId = frontendSessionIdFor(connectionId, context);
    if (!connectionRuntime.isCurrent(frontendSessionId, context.attemptToken)) return false;
    pendingProvenCredentials.delete(frontendSessionId);
    const connection = getConnection(connectionId);
    if (isCredentialPromptError(formatted, connection?.protocol)) {
      pendingCredentials.delete(frontendSessionId);
      return (
        sshCredentialPromptController?.setPromptForError(connectionId, formatted, {
          attemptToken: context.attemptToken,
          sessionId: context.sessionId || "",
        }) ?? false
      );
    }
    // 非凭证弹窗的失败路径没有别的清理点，明文凭证不能滞留到关 tab。
    pendingCredentials.delete(frontendSessionId);
    return false;
  }

  function requestCredentialPrompt(
    sessionId: string,
    error: unknown,
    context: CredentialPromptContext = {},
  ): boolean {
    const connectionId = getSessionInstance?.(sessionId)?.connectionId || "";
    if (!connectionId) return false;
    return (
      sshCredentialPromptController?.setPromptForError(connectionId, formatConnectionError(error), {
        ...context,
        sessionId,
      }) ?? false
    );
  }

  // 弹窗作答后把凭证选择写入档案（读全量→合并→PUT 由 writer 串行完成），
  // 保持列表项与后端一致后再刷新一次目录。
  async function saveCredentialSelection(
    connectionId: string,
    input: { username?: string; authMethod?: string },
    credentialId: string,
  ): Promise<void> {
    await profileWriter.updateProfileById(connectionId, (profile) => {
      const next = connectionPatchForCredential(profile, input, credentialId);
      const details = next.details;
      const current = getConnection(connectionId);
      const profileChanged =
        !current ||
        current.user !== next.user ||
        current.authMethod !== details.authMethod ||
        current.savedCredentialId !== credentialId;
      return profileChanged ? next : null;
    });
    await refreshConnectionList();
  }

  async function saveConnectionCredential(credentialName = ""): Promise<boolean> {
    const prompt = passwordSavePromptController?.answerPrompt();
    if (!prompt) return false;
    try {
      const saved = await profileWriter.updateProfileById(prompt.connectionId, async (profile) => {
        // 优先保存刚验证的临时材料（覆盖连接上可能陈旧的连接级密码，
        // 也是密钥材料唯一的来源）；没有临时材料时保存连接级密码。
        const input: ProvenCredential = prompt.proven ?? {
          authMethod: "password",
          username: profile.user,
          password: profile.password,
        };
        if (input.authMethod === "key") {
          if (!input.privateKey) return null;
        } else if (input.password === null || input.password === undefined) {
          // null/undefined 才是"无密码"（密文损坏降级等）；空串是合法认证材料。
          return null;
        }
        const credential: { id: string } = await createCredential(
          credentialPayload(input, String(credentialName || "").trim() || prompt.name),
        );
        // 提升到凭证管理后清除连接级密码，避免两份认证材料并存。
        return connectionPatchForCredential(
          profile,
          { username: input.username || profile.user, authMethod: input.authMethod },
          credential.id,
        );
      });
      if (!saved) return false;
      await refreshConnectionList();
      return true;
    } catch (error) {
      logger.error("password_save_prompt.answer_failed", error);
      return false;
    }
  }

  // "仅保留在此连接"（密钥材料为"不保存"）：默认只关闭本次弹窗，下次连接
  // 成功仍会询问；只有勾选"不再询问"才把 dismissed 持久化到连接选项
  // （零 IPC 的快速路径不发任何后端请求）。
  function keepConnectionCredentialLocal(dontAskAgain = false): boolean | Promise<boolean> {
    if (!dontAskAgain) {
      return (passwordSavePromptController?.answerPrompt() ?? null) !== null;
    }
    const prompt = passwordSavePromptController?.answerPrompt();
    if (!prompt) return Promise.resolve(false);
    return (async () => {
      try {
        const saved = await profileWriter.updateProfileById(prompt.connectionId, (profile) => ({
          ...profile,
          options: { ...profile.options, passwordPromptDismissed: true },
        }));
        if (!saved) return false;
        await refreshConnectionList();
        return true;
      } catch (error) {
        logger.error("password_save_prompt.answer_failed", error);
        return false;
      }
    })();
  }

  async function persistCredentialPrompt(
    prompt: SshCredentialPrompt,
    input: SshCredentialInput,
    persistence: string,
  ): Promise<boolean> {
    const connectionId = prompt.connectionId;
    if (prompt.sessionId && !getSessionInstance?.(prompt.sessionId)) return false;
    const current = getConnection(connectionId);
    if (!current) return false;

    if (persistence === "createNew") {
      const credential: { id: string } = await createCredential(
        credentialPayload(input, credentialNameFor(current, input.authMethod || "password")),
      );
      await saveCredentialSelection(connectionId, input, credential.id);
    } else if (persistence === "updateExisting" && prompt.currentCredentialId) {
      const fallbackName = credentialNameFor(current, input.authMethod || "password");
      const name = await credentialNameById(prompt.currentCredentialId, fallbackName);
      const credential: { id: string } = await updateCredential({
        id: prompt.currentCredentialId,
        ...credentialPayload(input, name),
      });
      await saveCredentialSelection(connectionId, input, credential.id);
    }

    // "临时使用"的输入先记为候选材料：它参与的连接一旦成功，就是
    // "保存到凭证管理"询问的对象（密钥模式无凭证的连接只有这条成功路径）。
    if (persistence === "temporary") {
      pendingProvenCredentials.set(eventTargetForPrompt(prompt), sshCredentialOverride(input));
    }
    if (prompt.onAnswer) {
      await prompt.onAnswer(input);
    } else if (persistence === "temporary") {
      reconnectSession(prompt.sessionId, credentialRetryOptions(current, input));
    } else {
      reconnectSession(prompt.sessionId);
    }
    return true;
  }

  async function maybeRequestTypeChangeConfirmation(
    prompt: SshCredentialPrompt,
    input: SshCredentialInput,
    persistence: string,
  ): Promise<boolean> {
    if (persistence !== "updateExisting" || input.typeChangeAction || !prompt.currentCredentialId) {
      return false;
    }
    const context = await loadCredentialChangeContext(prompt.currentCredentialId);
    const impact: { needsConfirmation?: boolean } = buildCredentialTypeChangeImpact({
      credential: context.credential,
      nextType: input.authMethod || "password",
      usages: context.usages,
      connections: context.connections,
    });
    if (!impact.needsConfirmation) return false;
    sshCredentialPromptController?.updatePrompt({
      ...prompt,
      typeChangeConfirm: impact,
      pendingInput: input,
    });
    return true;
  }

  async function answerCredentialPrompt(input: SshCredentialInput): Promise<boolean> {
    const prompt = sshCredentialPromptController?.answerPrompt();
    if (!prompt) return false;
    const connectionId = prompt.connectionId;
    const current = getConnection(connectionId);
    if (!current) return false;
    const persistence = resolvePersistence(input, prompt);

    logger.info("credential_prompt.answered", {
      connectionId,
      persistence,
      authMethod: input.authMethod,
    });

    try {
      if (await maybeRequestTypeChangeConfirmation(prompt, input, persistence)) return true;
      const persisted = await persistCredentialPrompt(prompt, input, persistence);
      if (!persisted) {
        // 会话实例已消失（用户已关掉 tab）：弹窗已被 answerPrompt 关闭，
        // 但不能再继续重连；按失败口径补发状态机事件并返回 false。
        logger.warn("credential_prompt.submit_aborted", {
          connectionId,
          reason: "session-gone",
        });
        dispatchConnectionEvent(eventTargetForPrompt(prompt), {
          type: CONNECTION_EVENT.OPEN_FAILED,
          payload: { error: (prompt.error ?? null) as ConnectionErrorInfo },
        });
        return false;
      }
      return true;
    } catch (error) {
      logger.error("credential_prompt.submit_failed", error);
      dispatchConnectionEvent(eventTargetForPrompt(prompt), {
        type: CONNECTION_EVENT.OPEN_FAILED,
        payload: { error: formatConnectionError(error) },
      });
      return false;
    }
  }

  function cancelCredentialPrompt(): boolean {
    const prompt = sshCredentialPromptController?.answerPrompt();
    if (!prompt) return false;
    logger.warn("credential_prompt.cancelled", {
      connectionId: prompt.connectionId,
      reason: prompt.reason,
    });
    pendingCredentials.delete(eventTargetForPrompt(prompt));
    pendingProvenCredentials.delete(eventTargetForPrompt(prompt));
    dispatchConnectionEvent(eventTargetForPrompt(prompt), {
      type: CONNECTION_EVENT.OPEN_FAILED,
      payload: { error: (prompt.error ?? null) as ConnectionErrorInfo },
    });
    return true;
  }

  function answerHostKeyPrompt(mode?: string): boolean {
    const answered = hostKeyPromptController.answerPrompt(mode);
    if (!answered?.prompt) return false;
    const { prompt, mode: resolvedMode } = answered;
    if (resolvedMode === "cancel") {
      logger.warn("host_key_prompt.cancelled", {
        connectionId: prompt.connectionId,
      });
      Promise.resolve(
        requestClose?.(prompt.connectionId, {
          openRequestId: prompt.openRequestId || prompt.sessionId || prompt.connectionId,
        }),
      ).catch((error: unknown) => {
        if (!isExpectedCloseError?.(error)) {
          logger.error("Failed to cancel pending SSH host-key connection", error);
        }
      });
      // 不能调用 connectionRuntime.cancel：cancel 进入 closing 相位，只有
      // closeSession 的 finally 会用 closeComplete 收尾；此处后端 pending open
      // 已由 terminal_connection_open_cancel 丢弃，没有进行中的会话关闭，
      // 必须用 finish 直接结束本次 attempt，否则 closing 残留会让后续
      // 回车重连被 connection.begin 拒绝（弹窗不再出现、终端无输出）。
      connectionRuntime.finish?.(prompt.sessionId || prompt.connectionId, prompt.attemptToken);
      finishConnectionAttempt?.(
        prompt.sessionId || prompt.connectionId,
        prompt.attemptToken ?? null,
      );
      pendingCredentials.delete(eventTargetForPrompt(prompt));
      pendingProvenCredentials.delete(eventTargetForPrompt(prompt));
      dispatchConnectionEvent(prompt.sessionId || prompt.connectionId, {
        type: CONNECTION_EVENT.HOST_KEY_CANCELLED,
      });
      return true;
    }

    logger.info("host_key_prompt.answered", {
      connectionId: prompt.connectionId,
      mode: resolvedMode,
    });
    const frontendSessionId = prompt.sessionId || prompt.connectionId;
    const backendOpenRequestId = prompt.openRequestId || frontendSessionId;
    if (!connectionRuntime.isCurrent(frontendSessionId, prompt.attemptToken)) {
      return false;
    }
    authenticateBackendConnection(prompt.connectionId, {
      openRequestId: backendOpenRequestId,
      trustHostKey: resolvedMode === "save",
      acceptHostKeyOnce: resolvedMode === "once",
      sshCredential: pendingCredentials.get(frontendSessionId),
      ...resolveTerminalGeometry(activeTerminalSize),
    })
      .then((response: OpenConnectionResponse | null) => {
        onAuthenticatedResponse?.(prompt.connectionId, response, {
          attemptToken: prompt.attemptToken,
          sessionId: prompt.sessionId || "",
        });
        // 认证成功与直连成功走同一入口：触发"保存到凭证管理"询问并统一
        // 清理待发送凭证（响应仍在等待下一次 host-key 挑战时保留凭证）。
        handleOpenResponse(prompt.connectionId, response, {
          attemptToken: prompt.attemptToken,
          sessionId: prompt.sessionId || "",
        });
      })
      .catch((error: unknown) => {
        logger.error("Failed to answer host key prompt", error);
        if (!connectionRuntime.isCurrent(frontendSessionId, prompt.attemptToken)) return;
        const context = {
          attemptToken: prompt.attemptToken,
          sessionId: prompt.sessionId || "",
        };
        if (!handleOpenError(prompt.connectionId, error, context)) {
          dispatchConnectionEvent(frontendSessionId, {
            type: CONNECTION_EVENT.HOST_KEY_AUTH_FAILED,
            payload: { error: formatConnectionError(error) },
          });
        }
      })
      .finally(() => {
        finishConnectionAttempt?.(frontendSessionId, prompt.attemptToken ?? null);
        connectionRuntime.finish?.(frontendSessionId, prompt.attemptToken);
      });
    return true;
  }

  return {
    answerCredentialPrompt,
    answerHostKeyPrompt,
    cancelCredentialPrompt,
    clearConnection,
    handleOpenError,
    handleOpenResponse,
    keepConnectionCredentialLocal,
    promoteProvenCredential,
    prepareOpenOptions,
    requestCredentialPrompt,
    saveConnectionCredential,
  };
}

export type SshConnectionFlow = ReturnType<typeof createSshConnectionFlow>;
