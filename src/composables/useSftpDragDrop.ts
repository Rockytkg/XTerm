import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createLogger } from "../utils/logger.ts";
import { createSftpDragNavigator } from "./sftpDragNavigation.ts";
import type { SftpRefreshRemoteFn } from "./sftpDragNavigation.ts";
import { createAsyncListenerLifecycle } from "../utils/asyncListeners.ts";
import { createRafThrottle } from "../utils/schedulers.ts";

const logger = createLogger("frontend.sftp.drag_drop");

function pathsFromDrop(event: DragEvent, onUnavailablePath: () => void): string[] {
  const files = Array.from(event.dataTransfer?.files ?? []);
  const paths = files
    .map((file) => (file as File & { path?: string }).path)
    .filter((path): path is string => Boolean(path));
  if (!paths.length && files.length) {
    onUnavailablePath();
  }
  return paths;
}

function cssPointFromPhysical(position?: { x: number; y: number } | null) {
  return {
    x: Number(position?.x) / (window.devicePixelRatio || 1),
    y: Number(position?.y) / (window.devicePixelRatio || 1),
  };
}

export function useSftpDragDrop({
  props,
  remotePath,
  remoteParent,
  errorMessage,
  refreshRemote,
  ownsBrowser,
  uploadLocalPaths,
  t,
}: {
  props: { visible?: boolean };
  remotePath: { value: string };
  remoteParent: { value: string };
  errorMessage: { value: string };
  refreshRemote: SftpRefreshRemoteFn;
  ownsBrowser?: (browser: Element) => boolean;
  uploadLocalPaths: (paths: string[], targetDirectory: string) => unknown;
  t: (key: string) => string;
}) {
  const dragActive = ref(false);
  const dropTargetPath = ref("");

  let uploadSession: {
    active: boolean;
    destinationDirectory: string;
    dropAllowed: boolean;
  } | null = null;
  const scheduleUploadTargetUpdate = createRafThrottle(updateUploadTargetAt);

  const navigator = createSftpDragNavigator({
    remotePath,
    remoteParent,
    refreshRemote,
    ownsBrowser,
    setDropTargetPath: (path) => {
      dropTargetPath.value = path;
    },
  });

  function ensureUploadSession() {
    if (!uploadSession) {
      uploadSession = {
        active: true,
        destinationDirectory: remotePath.value,
        dropAllowed: false,
      };
    }
    return uploadSession;
  }

  function updateUploadTargetAt(x: number, y: number, final = false): string {
    if (!props.visible || !Number.isFinite(x) || !Number.isFinite(y)) {
      resetUploadDrag();
      return "";
    }
    const session = ensureUploadSession();
    const target = navigator.updateFromPoint(x, y, session, { final });
    dragActive.value = target.insideBrowser;
    return session.dropAllowed ? session.destinationDirectory || "" : "";
  }

  function resetUploadDrag() {
    scheduleUploadTargetUpdate.cancel();
    if (uploadSession) uploadSession.active = false;
    uploadSession = null;
    dragActive.value = false;
    navigator.reset();
  }

  function uploadToCurrentTarget(paths: string[], x: number, y: number) {
    scheduleUploadTargetUpdate.cancel();
    if (!paths.length) {
      resetUploadDrag();
      return;
    }
    const targetDirectory = updateUploadTargetAt(x, y, true);
    resetUploadDrag();
    if (targetDirectory) {
      uploadLocalPaths([...new Set(paths)], targetDirectory);
    }
  }

  function onTableDomDragOver(event: DragEvent) {
    const dataTransfer = event.dataTransfer;
    if (!dataTransfer || !Array.from(dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    dataTransfer.dropEffect = "copy";
    scheduleUploadTargetUpdate(event.clientX, event.clientY);
  }

  function onTableDomDragLeave(event: DragEvent) {
    const relatedTarget = event.relatedTarget;
    const currentTarget = event.currentTarget as Node | null;
    if (relatedTarget instanceof Node && currentTarget?.contains(relatedTarget)) return;
    resetUploadDrag();
  }

  function onTableDomDrop(event: DragEvent) {
    event.preventDefault();
    uploadToCurrentTarget(
      pathsFromDrop(event, () => {
        errorMessage.value = t("sftp.dropPathUnavailable");
      }),
      event.clientX,
      event.clientY,
    );
  }

  const dragDropListener = createAsyncListenerLifecycle({
    canAttach: () => Boolean(props.visible),
    subscribe: () =>
      getCurrentWindow().onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          const point = cssPointFromPhysical(payload.position);
          scheduleUploadTargetUpdate(point.x, point.y);
        } else if (payload.type === "drop") {
          const point = cssPointFromPhysical(payload.position);
          uploadToCurrentTarget(payload.paths || [], point.x, point.y);
        } else {
          resetUploadDrag();
        }
      }),
    onSubscribeError: (error) => logger.error("sftp.drag-drop.subscribe.failed", error),
  });

  function attachDragDropListener() {
    return dragDropListener.attach();
  }

  function detachDragDropListener() {
    resetUploadDrag();
    dragDropListener.detach();
  }

  onMounted(async () => {
    await attachDragDropListener();
  });

  watch(
    () => props.visible,
    (visible) => {
      if (visible) {
        attachDragDropListener();
      } else {
        detachDragDropListener();
      }
    },
  );

  onBeforeUnmount(() => {
    resetUploadDrag();
    dragDropListener.dispose();
  });

  return {
    resetUploadDrag,
    dragActive,
    dropTargetPath,
    onTableDomDragLeave,
    onTableDomDragOver,
    onTableDomDrop,
  };
}
