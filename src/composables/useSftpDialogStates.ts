import { computed, onBeforeUnmount, ref } from "vue";

interface DirtyEditorDialogState {
  kind: string;
  open: boolean;
  resolver: ((value: any) => void) | null;
  tab: { name?: string; [key: string]: any } | null;
}

interface ConflictDialogState {
  description: string;
  kind: string;
  name: string;
  open: boolean;
  resolver: ((value: string) => void) | null;
  title: string;
}

function createDirtyEditorDialogState(): DirtyEditorDialogState {
  return {
    kind: "close",
    open: false,
    resolver: null,
    tab: null,
  };
}

function createConflictDialogState(): ConflictDialogState {
  return {
    description: "",
    kind: "upload",
    name: "",
    open: false,
    resolver: null,
    title: "",
  };
}

export function useSftpDialogStates({
  t,
}: {
  t: (key: string, params?: Record<string, unknown>) => string;
}) {
  const dirtyEditorDialog = ref(createDirtyEditorDialogState());
  const conflictDialog = ref(createConflictDialogState());

  const editorConfirmTitle = computed(() => {
    if (dirtyEditorDialog.value.kind === "overwrite") {
      return t("sftp.editor.overwriteTitle", { name: dirtyEditorDialog.value.tab?.name || "" });
    }
    return t("sftp.editor.unsavedFileTitle", { name: dirtyEditorDialog.value.tab?.name || "" });
  });

  const editorConfirmDescription = computed(() => {
    if (dirtyEditorDialog.value.kind === "overwrite") {
      return t("sftp.editor.overwriteChanged");
    }
    return t("sftp.editor.unsavedFileDescription", {
      name: dirtyEditorDialog.value.tab?.name || "",
    });
  });

  const editorConfirmText = computed(() =>
    dirtyEditorDialog.value.kind === "overwrite"
      ? t("sftp.editor.overwriteAction")
      : t("actions.save"),
  );

  const editorConfirmSecondaryText = computed(() =>
    dirtyEditorDialog.value.kind === "overwrite" ? "" : t("sftp.editor.discardChanges"),
  );

  function resetDirtyEditorDialog() {
    dirtyEditorDialog.value = createDirtyEditorDialogState();
  }

  function resetConflictDialog() {
    conflictDialog.value = createConflictDialogState();
  }

  // 新请求替换对话框状态前，必须先 resolve 旧 Promise，否则旧调用方永久悬挂；
  // 取消口径与 onBeforeUnmount 的清理保持一致。
  function resolvePendingDirtyEditorDialog() {
    if (dirtyEditorDialog.value.open) {
      resolveDirtyEditorAction(dirtyEditorDialog.value.kind === "overwrite" ? false : "cancel");
    }
  }

  function resolvePendingConflictDialog() {
    if (conflictDialog.value.open) {
      resolveConflictAction(conflictDialog.value.kind === "rename" ? "cancel" : "skip");
    }
  }

  function requestDirtyEditorAction(payload: {
    kind?: string;
    tab?: { name?: string; [key: string]: any } | null;
  }): Promise<any> {
    return new Promise((resolve) => {
      resolvePendingDirtyEditorDialog();
      dirtyEditorDialog.value = {
        kind: payload.kind || "close",
        open: true,
        resolver: resolve,
        tab: payload.tab || null,
      };
    });
  }

  function requestOverwriteEditorAction(payload: {
    kind?: string;
    tab?: { name?: string; [key: string]: any } | null;
  }) {
    return requestDirtyEditorAction({ ...payload, kind: "overwrite" });
  }

  function requestUploadConflictAction(payload: {
    name?: string;
    entry?: { name?: string };
  }): Promise<string> {
    return new Promise((resolve) => {
      resolvePendingConflictDialog();
      conflictDialog.value = {
        description: t("sftp.uploadOverwriteMessage", {
          name: payload.name || payload.entry?.name || "",
        }),
        kind: "upload",
        name: payload.name || payload.entry?.name || "",
        open: true,
        resolver: resolve,
        title: t("sftp.uploadOverwriteTitle", { name: payload.name || payload.entry?.name || "" }),
      };
    });
  }

  function requestRenameConflictAction(payload: {
    name?: string;
    entry?: { name?: string };
  }): Promise<string> {
    return new Promise((resolve) => {
      resolvePendingConflictDialog();
      conflictDialog.value = {
        description: t("sftp.renameConflictMessage", {
          name: payload.name || payload.entry?.name || "",
        }),
        kind: "rename",
        name: payload.name || payload.entry?.name || "",
        open: true,
        resolver: resolve,
        title: t("sftp.renameConflictTitle", { name: payload.name || payload.entry?.name || "" }),
      };
    });
  }

  function resolveDirtyEditorAction(action: string | boolean) {
    const resolver = dirtyEditorDialog.value.resolver;
    resetDirtyEditorDialog();
    resolver?.(action);
  }

  function resolveConflictAction(action: string) {
    const resolver = conflictDialog.value.resolver;
    resetConflictDialog();
    resolver?.(action);
  }

  function onDirtyEditorDialogOpenChange(value: boolean) {
    if (!value) {
      resolveDirtyEditorAction(dirtyEditorDialog.value.kind === "overwrite" ? false : "cancel");
    }
  }

  function onConflictDialogOpenChange(value: boolean) {
    if (!value) resolveConflictAction(conflictDialog.value.kind === "rename" ? "cancel" : "skip");
  }

  onBeforeUnmount(() => {
    resolvePendingDirtyEditorDialog();
    resolvePendingConflictDialog();
  });

  return {
    conflictDialog,
    dirtyEditorDialog,
    editorConfirmDescription,
    editorConfirmSecondaryText,
    editorConfirmText,
    editorConfirmTitle,
    onConflictDialogOpenChange,
    onDirtyEditorDialogOpenChange,
    requestDirtyEditorAction,
    requestRenameConflictAction,
    requestOverwriteEditorAction,
    requestUploadConflictAction,
    resolveConflictAction,
    resolveDirtyEditorAction,
  };
}
