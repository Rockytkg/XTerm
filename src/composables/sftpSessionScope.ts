import { connectionCan } from "../utils/connectionCapabilities.ts";

// SFTP 会话标识与失效守卫，由 SftpPanel 创建一次后传给各 SFTP composable 共用：
// 异步响应回来时据此丢弃已切换/已销毁会话的结果，避免串会话写入。
export interface SftpScopeSession {
  connectionId: string;
  sessionId: string;
  path: string;
}

export function createSftpSessionScope(props: { connection?: any; sessionId?: string | null }) {
  let disposed = false;

  function currentSession(path?: string): SftpScopeSession | null {
    if (!connectionCan(props.connection, "sftp") || !props.sessionId) return null;
    return {
      connectionId: props.connection?.id as string,
      sessionId: props.sessionId,
      path: path as string,
    };
  }

  function isStaleSession(
    session: { connectionId?: string | null; sessionId?: string | null } | null | undefined,
  ) {
    return (
      disposed ||
      !session ||
      !session.connectionId ||
      !session.sessionId ||
      !connectionCan(props.connection, "sftp") ||
      props.connection?.id !== session.connectionId ||
      props.sessionId !== session.sessionId
    );
  }

  function isDisposed() {
    return disposed;
  }

  function setDisposed(value: unknown) {
    disposed = Boolean(value);
  }

  return {
    currentSession,
    isDisposed,
    isStaleSession,
    setDisposed,
  };
}
