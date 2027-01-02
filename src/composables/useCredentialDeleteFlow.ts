import { computed, ref } from "vue";
import { clearCredentialReferences, deleteCredential } from "../services/credentials.ts";
import { createLogger } from "../utils/logger.ts";
import { useDialogExitTeardown } from "./useDialogExitTeardown.ts";

const logger = createLogger("frontend.credentials.delete_flow");

export interface PendingCredentialDelete {
  id: string;
  name: any;
  usages: any[];
}

export function normalizeCredentialUsages(usages: unknown, credentialId: string) {
  const seen = new Set<string>();
  return (Array.isArray(usages) ? usages : [])
    .filter((usage: any) => usage?.credentialId === credentialId && usage.connectionId)
    .map((usage: any) => ({
      connectionId: usage.connectionId,
      connectionName: usage.connectionName || usage.connectionId,
      relation: usage.relation || "connection",
    }))
    .filter((usage) => {
      const key = `${usage.connectionId}:${usage.relation}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function useCredentialDeleteFlow({
  t = (key: string) => key,
  showToast,
  getUsages,
  onDeleted,
  onFailed,
}: {
  t?: (key: string, params?: Record<string, unknown>) => string;
  showToast?: (toast: Record<string, any>) => unknown;
  getUsages?: (id: string) => any[];
  onDeleted?: (pending: PendingCredentialDelete) => unknown | Promise<unknown>;
  onFailed?: (error: unknown, pending: PendingCredentialDelete) => unknown | Promise<unknown>;
} = {}) {
  const credentialDeleteOpen = ref(false);
  const pendingCredentialDelete = ref<PendingCredentialDelete | null>(null);
  const credentialDeleteBusy = ref(false);
  const { scheduleExitTeardown, cancelExitTeardown } = useDialogExitTeardown();

  const pendingCredentialDeleteDescription = computed(() => {
    const pending = pendingCredentialDelete.value;
    if (!pending) return "";
    const key = pending.usages.length
      ? "relationshipGraph.confirm.credentialDelete.usedDescription"
      : "relationshipGraph.confirm.credentialDelete.description";
    return t(key, {
      name: pending.name,
      count: pending.usages.length,
    });
  });

  function requestCredentialDelete(
    credential: { id?: string; name?: string; title?: string } = {},
  ) {
    if (!credential.id) return;
    cancelExitTeardown();
    pendingCredentialDelete.value = {
      id: credential.id,
      name: credential.name || credential.title || credential.id,
      usages: typeof getUsages === "function" ? getUsages(credential.id) : [],
    };
    credentialDeleteOpen.value = true;
  }

  function closeCredentialDeleteDialog() {
    credentialDeleteOpen.value = false;
    // 退出动画仍在渲染确认内容，pending 数据延迟到动画结束后清空
    scheduleExitTeardown(() => {
      pendingCredentialDelete.value = null;
    });
  }

  async function confirmCredentialDelete() {
    const pending = pendingCredentialDelete.value;
    if (!pending || credentialDeleteBusy.value) return;
    credentialDeleteBusy.value = true;
    try {
      if (pending.usages.length) {
        await clearCredentialReferences(pending.id);
      }
      await deleteCredential(pending.id);
      closeCredentialDeleteDialog();
      await onDeleted?.(pending);
      showToast?.({ type: "success", title: t("notifications.credentialDeleted") });
    } catch (error) {
      logger.error("credential.delete.failed", error);
      await onFailed?.(error, pending);
      showToast?.({
        type: "error",
        title: t("notifications.credentialDeleteFailed"),
        message: String(error),
      });
    } finally {
      credentialDeleteBusy.value = false;
    }
  }

  function cancelCredentialDelete() {
    if (credentialDeleteBusy.value) return;
    closeCredentialDeleteDialog();
  }

  return {
    credentialDeleteOpen,
    pendingCredentialDelete,
    credentialDeleteBusy,
    pendingCredentialDeleteDescription,
    requestCredentialDelete,
    confirmCredentialDelete,
    cancelCredentialDelete,
  };
}
