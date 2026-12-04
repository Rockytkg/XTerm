import { ref } from "vue";
import { isSerialProtocol, isSshProtocol, isTelnetProtocol } from "../utils/connectionProtocols.js";

/**
 * 连接级密码的"保存到凭证管理"询问。
 * 只要密码未提升到凭证管理且未勾选"不再询问"，每次连接成功都会弹出；
 * 密码本身留在后端连接记录里（加密），这里只持有展示所需的元数据。
 */
export function createPasswordSavePromptController({ getConnection }) {
  const passwordSavePrompt = ref(null);

  function maybePromptOnConnected(connectionId) {
    if (passwordSavePrompt.value) return false;
    const connection = getConnection?.(connectionId);
    if (!connection || connection.source === "transient" || connection.external) return false;
    if (!connection.passwordSet || connection.savedCredentialId) return false;
    if (connection.passwordPromptDismissed) return false;
    // 只有连接成功能证明密码有效，"保存到凭证管理"才有意义：
    // 串口无认证、Telnet 为带内交互登录，open 成功与密码无关，永不询问；
    // 空密码对 SSH/VNC/RDP 是合法认证材料（如 PermitEmptyPasswords、
    // VNC 空口令映射 security=None），passwordSet 命中即照常询问。
    if (isSerialProtocol(connection.protocol) || isTelnetProtocol(connection.protocol)) {
      return false;
    }
    // SSH 密钥认证的有效材料是密钥（密钥模式下连接级密码被清空）；
    // 此时询问并保存会把 authMethod 翻转成空密码认证，直接弄坏连接。
    if (isSshProtocol(connection.protocol) && connection.authMethod === "key") return false;
    passwordSavePrompt.value = {
      connectionId,
      name: connection.name || connection.host || connection.id,
    };
    return true;
  }

  function answerPrompt() {
    const prompt = passwordSavePrompt.value;
    passwordSavePrompt.value = null;
    return prompt;
  }

  function cancelPromptForConnection(connectionId) {
    if (passwordSavePrompt.value?.connectionId !== connectionId) return false;
    passwordSavePrompt.value = null;
    return true;
  }

  return {
    answerPrompt,
    cancelPromptForConnection,
    maybePromptOnConnected,
    passwordSavePrompt,
  };
}
