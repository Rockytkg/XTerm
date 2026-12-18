import { ref } from "vue";
import { isSerialProtocol, isSshProtocol, isTelnetProtocol } from "../utils/connectionProtocols.js";

/**
 * 连接级认证材料的"保存到凭证管理"询问。
 * 材料有两类：连接记录上的连接级密码（passwordSet），以及交互式凭证弹窗
 * "临时使用"且刚被连接成功验证的密码/密钥（proven，由连接流程上报）。
 * 只要材料未提升到凭证管理且未勾选"不再询问"，每次连接成功都会弹出；
 * 弹窗只持有展示元数据与内存中的临时材料，连接级密码本体留在后端。
 */
export function createPasswordSavePromptController({ getConnection }) {
  const passwordSavePrompt = ref(null);
  // 已验证但尚未处理的临时材料（connectionId → { authMethod, username, ... }）。
  // 密钥模式无凭证的连接只有"临时输入"这一条成功路径，密钥材料只存在于这里。
  const provenCredentials = new Map();

  const waiting = new Map();
  let activeSession = "";

  function maybePromptOnConnected(
    connectionId,
    sessionId = connectionId,
    proven = provenCredentials.get(connectionId) ?? null,
  ) {
    provenCredentials.delete(connectionId);
    const connection = getConnection?.(connectionId);
    if (!connection || connection.source === "transient" || connection.external) return false;
    if (connection.savedCredentialId || connection.passwordPromptDismissed) return false;
    // 只有连接成功能证明材料有效，"保存到凭证管理"才有意义：串口/Telnet
    // 的连接级密码只用于带内登录代填（startup auth 在字节流里代答登录
    // 提示），open 成功并不验证它，永不询问；空密码对 SSH/VNC/RDP 是合法
    // 认证材料（PermitEmptyPasswords、VNC 空口令映射 security=None），
    // passwordSet 命中即照常询问。
    if (isSerialProtocol(connection.protocol) || isTelnetProtocol(connection.protocol)) {
      return false;
    }

    // 可提升的对象：连接级密码（passwordSet）或刚验证的临时凭证，两者皆无则不弹。
    if (!connection.passwordSet && !proven) return false;
    // SSH 密钥模式的连接级密码恒为加密空串占位（passwordSet 信号拦不住），
    // 材料只能来自刚验证的临时输入；没有它而保存会把 authMethod 翻转成
    // 空密码认证，直接弄坏连接。
    if (isSshProtocol(connection.protocol) && connection.authMethod === "key" && !proven) {
      return false;
    }
    if (passwordSavePrompt.value) {
      if (passwordSavePrompt.value.connectionId !== connectionId) {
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

  // 连接成功路径上报刚验证的临时材料；弹窗出现时随快照一并消费。
  function noteProvenCredential(connectionId, credential) {
    if (!connectionId || !credential) return false;
    provenCredentials.set(connectionId, credential);
    return true;
  }

  function answerPrompt() {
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

  function cancelPromptForConnection(connectionId, sessionId = "") {
    provenCredentials.delete(connectionId);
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
    noteProvenCredential,
    passwordSavePrompt,
  };
}
