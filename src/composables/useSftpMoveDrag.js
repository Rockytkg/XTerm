import { onBeforeUnmount, ref } from "vue";
import {
  createSftpDragNavigator,
  isSameOrChildPath,
  normalizeRemotePath,
} from "./sftpDragNavigation";
import { NAME_CONFLICT_ACTION, resolveNameConflict } from "./sftpRemoteOperations";
import { renameRemoteSftp } from "../services/sftp";
import { createRafThrottle } from "../utils/schedulers";

const LEFT_MOUSE_BUTTON = 0;
const DRAG_THRESHOLD = 5;
const LONG_PRESS_MS = 180;
const GHOST_OFFSET = 12;

function safeMessage(error) {
  return String(error?.message || error || "");
}

export function useSftpMoveDrag({
  props,
  remotePath,
  remoteParent,
  remoteFiles,
  remoteFileByName,
  remoteFileMapForPath,
  refreshCurrentDirectoryIncremental = () => {},
  selectedNames,
  inlineEdit,
  loading,
  errorMessage,
  refreshRemote,
  closeContextMenu,
  requestRenameConflictAction = () => Promise.resolve("cancel"),
  t,
}) {
  const tableBodyRef = ref(null);
  const moveDragActive = ref(false);
  const moveDestination = ref("");
  const moveDropTargetPath = ref("");

  let pendingPress = null;
  let activeDrag = null;
  let longPressTimer = 0;
  let ghostEl = null;
  let suppressClick = false;
  let disposed = false;

  const updateActiveDragFromPointer = createRafThrottle((x, y, final = false) => {
    if (!activeDrag) return;
    positionGhost(x, y);
    navigator.updateFromPoint(x, y, activeDrag, {
      sourcePath: activeDrag.entry.path,
      final,
    });
  });

  const navigator = createSftpDragNavigator({
    remotePath,
    remoteParent,
    refreshRemote,
    ownsBrowser: (browser) => !!tableBodyRef.value && browser.contains(tableBodyRef.value),
    setDropTargetPath: (path) => {
      moveDropTargetPath.value = path;
      moveDestination.value =
        activeDrag?.dropAllowed && activeDrag.destinationDirectory !== activeDrag.sourceDirectory
          ? activeDrag.destinationDirectory
          : "";
    },
  });

  function entryByPath(path) {
    return remoteFiles.value.find((entry) => entry.path === path) || null;
  }

  function clearLongPressTimer() {
    if (!longPressTimer) return;
    window.clearTimeout(longPressTimer);
    longPressTimer = 0;
  }

  function removeGhost() {
    ghostEl?.remove();
    ghostEl = null;
  }

  function createGhost(entry, sourceRow, x, y) {
    removeGhost();
    const rect = sourceRow.getBoundingClientRect();
    const ghost = document.createElement("div");
    ghost.className = "sftp-move-drag-ghost";
    ghost.style.width = `${Math.max(180, Math.min(rect.width, 520))}px`;

    const kind = document.createElement("span");
    kind.className = "sftp-move-drag-ghost-kind";
    kind.textContent = entry.kind === "dir" ? t("sftp.folder") : t("sftp.file");

    const name = document.createElement("span");
    name.className = "sftp-move-drag-ghost-name";
    name.textContent = entry.name;

    ghost.append(kind, name);
    document.body.appendChild(ghost);
    ghostEl = ghost;
    positionGhost(x, y);
  }

  function positionGhost(x, y) {
    if (!ghostEl) return;
    ghostEl.style.transform = `translate3d(${x + GHOST_OFFSET}px, ${y + GHOST_OFFSET}px, 0)`;
  }

  function stopTracking() {
    clearLongPressTimer();
    pendingPress = null;
    window.removeEventListener("keydown", onDragKey, true);
    window.removeEventListener("mousemove", onDragMouseMove, true);
    window.removeEventListener("mouseup", onDragMouseUp, true);
    window.removeEventListener("blur", cancelDrag);
  }

  function resetDragState() {
    if (activeDrag) activeDrag.active = false;
    stopTracking();
    navigator.reset();
    updateActiveDragFromPointer.cancel();
    removeGhost();
    activeDrag = null;
    moveDestination.value = "";
    moveDragActive.value = false;
    document.body.classList.remove("sftp-move-dragging");
  }

  function sessionSnapshot() {
    return {
      connectionId: props.connection?.id || "",
      sessionId: props.sessionId || "",
    };
  }

  function isStaleSession(session) {
    return (
      disposed ||
      !props.visible ||
      !session.connectionId ||
      !session.sessionId ||
      props.connection?.id !== session.connectionId ||
      props.sessionId !== session.sessionId
    );
  }

  function onDragKey(event) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    cancelDrag();
  }

  function cancelDrag() {
    resetDragState();
    suppressClick = false;
  }

  async function commitMove(drag) {
    const session = drag.session;
    if (!session || isStaleSession(session)) return;
    const destinationDirectory = drag.destinationDirectory || remotePath.value;
    const sourceDirectory = drag.sourceDirectory || remotePath.value;
    const fromPath = drag.entry.path;

    if (normalizeRemotePath(sourceDirectory) === normalizeRemotePath(destinationDirectory)) {
      return;
    }

    if (drag.entry.kind === "dir" && isSameOrChildPath(destinationDirectory, fromPath)) {
      if (isStaleSession(session)) return;
      errorMessage.value = t("sftp.moveIntoSelf");
      await refreshRemote(remotePath.value, { suppressError: true });
      return;
    }

    try {
      const targetEntries =
        normalizeRemotePath(destinationDirectory) === normalizeRemotePath(remotePath.value)
          ? remoteFileByName.value || new Map()
          : await remoteFileMapForPath(destinationDirectory);
      if (isStaleSession(session)) return;
      const conflict = await resolveNameConflict({
        sourcePath: drag.entry.path,
        sourceEntry: drag.entry,
        targetFileByName: targetEntries,
        targetName: drag.entry.name,
        requestConflictAction: requestRenameConflictAction,
        defaultAction: NAME_CONFLICT_ACTION.CREATE,
        skipAction: NAME_CONFLICT_ACTION.CANCEL,
      });
      if (conflict.cancelled) {
        return;
      }
      if (isStaleSession(session)) return;
      await renameRemoteSftp(
        session.connectionId,
        session.sessionId,
        fromPath,
        destinationDirectory,
        drag.entry.name,
        conflict.action,
      );
      if (isStaleSession(session)) return;
      await refreshCurrentDirectoryIncremental();
    } catch (error) {
      if (isStaleSession(session)) return;
      errorMessage.value = `${t("sftp.moveFailed")}: ${safeMessage(error)}`;
      await refreshRemote(remotePath.value, { suppressError: true });
    }
  }

  function beginDrag() {
    if (!pendingPress) return;
    const { entry, row, session, sourceDirectory, x, y } = pendingPress;
    if (
      !tableBodyRef.value?.contains(row) ||
      row.dataset.path !== entry.path ||
      isStaleSession(session) ||
      normalizeRemotePath(sourceDirectory) !== normalizeRemotePath(remotePath.value)
    ) {
      stopTracking();
      return;
    }
    clearLongPressTimer();
    pendingPress = null;
    activeDrag = {
      active: true,
      entry,
      session,
      sourceDirectory,
      destinationDirectory: sourceDirectory,
      dropAllowed: true,
    };
    selectedNames.value = new Set([entry.name]);
    closeContextMenu();
    moveDragActive.value = true;
    document.body.classList.add("sftp-move-dragging");
    createGhost(entry, row, x, y);
    suppressClick = true;
  }

  function onDragMouseMove(event) {
    if (event.buttons === 0) return cancelDrag();
    event.preventDefault();
    if (activeDrag) {
      if (isStaleSession(activeDrag.session)) return cancelDrag();
      event.stopPropagation();
      updateActiveDragFromPointer(event.clientX, event.clientY);
      return;
    }
    const dx = event.clientX - pendingPress.startX;
    const dy = event.clientY - pendingPress.startY;
    pendingPress.x = event.clientX;
    pendingPress.y = event.clientY;
    if (dx * dx + dy * dy >= DRAG_THRESHOLD ** 2) {
      beginDrag();
      if (activeDrag) updateActiveDragFromPointer(event.clientX, event.clientY);
    }
  }

  function onDragMouseUp(event) {
    if (event.button !== LEFT_MOUSE_BUTTON) return;
    if (!activeDrag) return stopTracking();
    event.preventDefault();
    event.stopPropagation();
    updateActiveDragFromPointer(event.clientX, event.clientY, true);
    updateActiveDragFromPointer.flush();
    const drag = activeDrag;
    resetDragState();
    if (drag?.dropAllowed) void commitMove(drag);
  }

  function onMoveMouseDown(event) {
    if (event.button !== LEFT_MOUSE_BUTTON) return;
    suppressClick = false;
    if (event.shiftKey || event.ctrlKey || event.metaKey || activeDrag) return;
    if (!props.visible || loading.value || inlineEdit.value.active) return;
    const row = event.target?.closest?.(".sftp-move-draggable");
    if (!row || !tableBodyRef.value?.contains(row)) return;

    const entry = entryByPath(row.dataset.path || "");
    if (!entry || entry.name === "..") return;

    event.preventDefault();
    row.focus({ preventScroll: true });
    if (pendingPress) stopTracking();
    pendingPress = {
      entry: { ...entry },
      row,
      session: sessionSnapshot(),
      sourceDirectory: remotePath.value,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
    };
    longPressTimer = window.setTimeout(beginDrag, LONG_PRESS_MS);
    window.addEventListener("mousemove", onDragMouseMove, true);
    window.addEventListener("mouseup", onDragMouseUp, true);
    // 切目录移除焦点行时也会触发 blur，只监听窗口自身失焦。
    window.addEventListener("blur", cancelDrag);
    window.addEventListener("keydown", onDragKey, true);
  }

  function suppressMoveClick(event) {
    if (!suppressClick) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }

  onBeforeUnmount(() => {
    disposed = true;
    resetDragState();
  });

  return {
    cancelDrag,
    moveDestination,
    moveDragActive,
    moveDropTargetPath,
    onMoveMouseDown,
    suppressMoveClick,
    tableBodyRef,
  };
}
