import { ref } from "vue";
import { isSerialProtocol, isSshProtocol, isTelnetProtocol } from "../utils/connectionProtocols.ts";
import type { CatalogConnection } from "./connectionTypes.ts";

export type ProvenCredential = {
  authMethod: string;
  username?: string;
  password?: string | null;
  privateKey?: string;
  passphrase?: string;
};

export type PasswordSavePrompt = {
  connectionId: string;
  name: string;
  credType: "key" | "password";
  proven: ProvenCredential | null;
};

/**
 * 连接级认证材料的"保存到凭证管理"询问。
 * 材料有两类：连接记录上的连接级密码（passwordSet），以及交互式凭证弹窗
 * "临时使用"且刚被连接成功验证的密码/密钥（proven，由连接流程上报）。
 * 只要材料未提升到凭证管理且未勾选"不再询问"，每次连接成功都会弹出；
 * 弹窗只持有展示元数据与内存中的临时材料，连接级密码本体留在后端。
 */
export function createPasswordSavePromptController({
  getConnection,
}: {
  getConnection: (id: string) => CatalogConnection | null | undefined;
}) {
  const passwordSavePrompt = ref<PasswordSavePrompt | null>(null);
  // 按 connectionId 去重：同一连接多次连上只保留最新一次会话来源；不直接复用
  // sessionPromptQueue（后者按 sessionId 分键且 take 时直接顶入，这里递补前必须重查 profile 状态）。
  const waiting = new Map<string, { sessionId: string; proven: ProvenCredential | null }>();
  let activeSession = "";

  function maybePromptOnConnected(
    connectionId: string,
    sessionId: string = connectionId,
    proven: ProvenCredential | null = null,
  ): boolean {
    const connection = getConnection?.(connectionId);
    if (!connection || connection.source === "transient" || connection.external) return false;
    if (connection.savedCredentialId || connection.passwordPromptDismissed) return false;
    // 串口/Telnet 的连接级密码只做带内登录代填，open 成功并不验证它，永不询问。
    if (isSerialProtocol(connection.protocol) || isTelnetProtocol(connection.protocol)) {
      return false;
    }
    // 可提升的对象：连接级密码（passwordSet）或刚验证的临时凭证，两者皆无则不弹。
    if (!connection.passwordSet && !proven) return false;
    // SSH 密钥模式的连接级密码恒为加密空串占位（passwordSet 信号拦不住），
    // 没有刚验证的临时输入而保存会把 authMethod 翻转成空密码认证。
    if (isSshProtocol(connection.protocol) && connection.authMethod === "key" && !proven) {
      return false;
    }
    const activePrompt = passwordSavePrompt.value;
    if (activePrompt) {
      if (activePrompt.connectionId !== connectionId) {
        waiting.set(connectionId, { sessionId, proven });
      }
      return false;
    }
    activeSession = sessionId;
    passwordSavePrompt.value = {
      connectionId,
      name: connection.name || connection.host || connection.id,
      credType: proven?.authMethod === "key" ? "key" : "password",
      proven,
    };
    return true;
  }

  function answerPrompt(): PasswordSavePrompt | null {
    const prompt = passwordSavePrompt.value;
    passwordSavePrompt.value = null;
    activeSession = "";
    // 排队期间连接可能已被删除、绑定或关闭询问，展示前重新检查。
    for (const [id, item] of waiting) {
      waiting.delete(id);
      if (maybePromptOnConnected(id, item.sessionId, item.proven)) break;
    }
    return prompt;
  }

  function cancelPromptForConnection(connectionId: string, sessionId = ""): boolean {
    if (!sessionId || waiting.get(connectionId)?.sessionId === sessionId) {
      waiting.delete(connectionId);
    }
    if (passwordSavePrompt.value?.connectionId !== connectionId) return false;
    if (sessionId && activeSession !== sessionId) return false;
    answerPrompt();
    return true;
  }

  return {
    answerPrompt,
    cancelPromptForConnection,
    maybePromptOnConnected,
    passwordSavePrompt,
  };
}

export type PasswordSavePromptController = ReturnType<typeof createPasswordSavePromptController>;
