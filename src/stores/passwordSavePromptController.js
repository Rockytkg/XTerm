import { ref } from "vue";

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
