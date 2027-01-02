import { useI18n } from "vue-i18n";
import type { ScriptSessionInfo } from "../services/scripting/scriptApi.ts";
import { SCRIPT_RUN_STATUS, startScript } from "../services/scripting/scriptRunner.ts";
import { useWorkspaceStore } from "../stores/workspaceStore.ts";
import { useToasts } from "./useToasts.ts";

// 把脚本引擎接到工作区会话上：负责解析目标会话与运行结果的通知。
// 输入/输出能力由终端上加载的 ScriptBridgeAddon 提供，脚本引擎按会话 id 动态获取。
export function useScriptExecution() {
  const { t } = useI18n();
  const { showToast, updateToast } = useToasts();
  const workspace = useWorkspaceStore();

  function sessionLabel(frontendSessionId: string): string {
    const session = workspace.openSessions.find((item) => item.id === frontendSessionId);
    return session?.name || session?.host || frontendSessionId;
  }

  // 透传给脚本的会话元数据：只取非敏感连接信息，密码/私钥等凭证不离开凭证存储。
  function sessionInfo(frontendSessionId: string): ScriptSessionInfo {
    const session = workspace.openSessions.find((item) => item.id === frontendSessionId);
    const capabilities = session?.capabilities;
    return {
      protocol: session?.protocol || "",
      host: session?.host || "",
      port: session?.port ?? "",
      username: session?.user || "",
      backspaceSends: session?.backspaceSends || "",
      capabilities: capabilities ? { ...capabilities } : {},
    };
  }

  async function runScriptOnSession(
    script: { code?: string; name?: string },
    frontendSessionId: string,
  ) {
    if (!script?.code?.trim()) {
      showToast({ type: "warning", title: t("notifications.scriptEmpty") });
      return null;
    }
    if (!frontendSessionId) {
      showToast({ type: "error", title: t("notifications.scriptNoTarget") });
      return null;
    }
    const { run, finished } = startScript(script, {
      targetSessionId: frontendSessionId,
      targetLabel: sessionLabel(frontendSessionId),
      sessionInfo: sessionInfo(frontendSessionId),
    });
    const toastId = showToast({ type: "script", run, duration: Infinity });
    await finished;
    // run 在 await 期间被引擎原地推进，status 静态类型停留在初始字面量需放宽。
    const status = run.status as string;
    const failed = status === SCRIPT_RUN_STATUS.ERROR;
    const stopped = status === SCRIPT_RUN_STATUS.STOPPED;
    const title = failed
      ? "notifications.scriptFailed"
      : stopped
        ? "notifications.scriptStopped"
        : "notifications.scriptFinished";
    updateToast(toastId, {
      run: null,
      type: failed ? "error" : stopped ? "info" : "success",
      title: t(title, { name: run.scriptName || t("scripts.untitled") }),
      message: run.error,
    });
    return run;
  }

  function runScriptOnActiveSession(script: any) {
    return runScriptOnSession(script, workspace.activeConnection || "");
  }

  return { runScriptOnActiveSession };
}
