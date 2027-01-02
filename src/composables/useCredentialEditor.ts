import { computed, ref } from "vue";
import { choosePrivateKey, createCredential, updateCredential } from "../services/credentials.ts";
import { useDialogExitTeardown } from "./useDialogExitTeardown.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.credentials.editor");

function defaultPasswordForm() {
  return { name: "", password: "" };
}

function defaultKeyForm() {
  return {
    name: "",
    privateKey: "",
    passphrase: "",
  };
}

function credentialPayload(
  type: string | null,
  passwordForm: { name: string; password?: string },
  keyForm: { name: string; privateKey: string; passphrase: string },
) {
  if (type === "password") {
    return {
      credType: "password",
      name: passwordForm.name.trim(),
      password: passwordForm.password,
    };
  }

  return {
    credType: "key",
    name: keyForm.name.trim(),
    privateKey: keyForm.privateKey,
    passphrase: keyForm.passphrase,
  };
}

export function useCredentialEditor({
  t,
  showToast,
}: {
  t: (key: string) => string;
  showToast: (toast: Record<string, any>) => unknown;
}) {
  const addingType = ref<string | null>(null);
  const credentialDialogOpen = ref(false);
  const editingCredential = ref<Record<string, any> | null>(null);
  const editingId = ref<string | null>(null);
  const formError = ref("");
  const passwordForm = ref<{ name: string; password?: string }>(defaultPasswordForm());
  const keyForm = ref(defaultKeyForm());
  const { scheduleExitTeardown, cancelExitTeardown } = useDialogExitTeardown();

  const canSave = computed(() => {
    if (addingType.value === "password") {
      return Boolean(passwordForm.value.name.trim());
    }
    if (addingType.value === "key") {
      return (
        keyForm.value.name.trim() &&
        ((editingId.value && editingCredential.value?.credType === "key") ||
          keyForm.value.privateKey.trim())
      );
    }
    return false;
  });

  const credentialDialogTitle = computed(() =>
    editingId.value ? t("actions.edit") : t("credentials.add"),
  );

  function resetForms() {
    passwordForm.value = defaultPasswordForm();
    keyForm.value = defaultKeyForm();
  }

  function resetEditorState() {
    addingType.value = null;
    editingCredential.value = null;
    editingId.value = null;
    formError.value = "";
    resetForms();
  }

  function startAdd(type: string) {
    cancelExitTeardown();
    resetEditorState();
    addingType.value = type;
    credentialDialogOpen.value = true;
  }

  function startEdit(credential: {
    id: string;
    credType: string;
    name?: string;
    [key: string]: any;
  }) {
    cancelExitTeardown();
    resetEditorState();
    addingType.value = credential.credType;
    editingCredential.value = credential;
    editingId.value = credential.id;
    credentialDialogOpen.value = true;
    passwordForm.value = {
      name: credential.name || "",
      password: credential.credType === "password" ? undefined : "",
    };
    keyForm.value = {
      name: credential.name || "",
      privateKey: "",
      passphrase: "",
    };
  }

  // 关闭只翻转 open；addingType/编辑目标等驱动渲染的状态延迟到退出动画
  // 结束后重置，否则弹壳会在消失途中被重渲染（密码表单换成更高的私钥
  // 表单、标题从"编辑"闪回"添加"）。
  function closeEditor() {
    credentialDialogOpen.value = false;
    scheduleExitTeardown(resetEditorState);
  }

  function onCredentialDialogOpenChange(value: boolean) {
    credentialDialogOpen.value = value;
    if (value) {
      cancelExitTeardown();
    } else {
      scheduleExitTeardown(resetEditorState);
    }
  }

  function selectCredentialType(type: string) {
    if (addingType.value === type) return;
    const previousType = addingType.value;
    addingType.value = type;
    formError.value = "";
    if (previousType === "password" && type === "key") {
      keyForm.value = {
        ...keyForm.value,
        name: keyForm.value.name || passwordForm.value.name,
      };
    } else if (previousType === "key" && type === "password") {
      passwordForm.value = {
        ...passwordForm.value,
        name: passwordForm.value.name || keyForm.value.name,
      };
    }
  }

  async function pickPrivateKeyFile() {
    formError.value = "";
    try {
      const privateKey = await choosePrivateKey(t("credentials.fields.choosePrivateKeyTitle"));
      if (privateKey) {
        keyForm.value.privateKey = privateKey;
      }
    } catch (error) {
      formError.value = String(error);
    }
  }

  function buildCredentialSaveRequest({ mode }: { mode?: string } = {}) {
    formError.value = "";
    logger.info(
      "credential.save.requested",
      addingType.value,
      editingId.value ? "(edit)" : "(new)",
    );

    const type = addingType.value;
    if (!canSave.value) return null;

    const payload = credentialPayload(type, passwordForm.value, keyForm.value);
    const resolvedMode = mode || (editingId.value ? "updateExisting" : "createNew");
    return {
      credential: editingCredential.value,
      mode: resolvedMode,
      payload,
    };
  }

  async function persistCredentialRequest(
    request:
      { mode: string; credential?: Record<string, any> | null; payload: any } | null | undefined,
  ) {
    if (!request) return null;
    const saved = await (
      request.mode === "updateExisting"
        ? updateCredential({ id: request.credential?.id, ...request.payload })
        : createCredential(request.payload)
    ).catch((error) => {
      formError.value = String(error);
      showToast({
        type: "error",
        title: t("notifications.credentialSaveFailed"),
        message: String(error),
      });
      return null;
    });

    return saved;
  }

  return {
    addingType,
    buildCredentialSaveRequest,
    canSave,
    closeEditor,
    credentialDialogOpen,
    credentialDialogTitle,
    editingId,
    formError,
    keyForm,
    onCredentialDialogOpenChange,
    passwordForm,
    persistCredentialRequest,
    pickPrivateKeyFile,
    selectCredentialType,
    startAdd,
    startEdit,
  };
}
