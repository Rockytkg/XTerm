import { nextTick } from "vue";

const ENTER_DIRECTORY_DELAY_MS = 460;

export function normalizeRemotePath(path?: string | null): string {
  const rawPath = path || "";
  if (!path) return ".";
  const absolute = rawPath.startsWith("/");
  const parts: string[] = [];
  for (const part of rawPath.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!absolute) {
        parts.push(part);
      }
      continue;
    }
    parts.push(part);
  }
  if (absolute) return parts.length ? `/${parts.join("/")}` : "/";
  return parts.length ? parts.join("/") : ".";
}

export function isSameOrChildPath(path: string, parent: string): boolean {
  const normalizedPath = normalizeRemotePath(path);
  const normalizedParent = normalizeRemotePath(parent);
  if (normalizedPath === normalizedParent) return true;
  const prefix = normalizedParent.endsWith("/") ? normalizedParent : `${normalizedParent}/`;
  return normalizedPath.startsWith(prefix);
}

function browserFromPoint(
  x: number,
  y: number,
): { element: Element | null; browser: Element | null } {
  const element = document.elementFromPoint(x, y);
  const browser = element?.closest?.(".sftp-browser");
  if (!browser) return { element: null, browser: null };
  return { element, browser };
}

interface DragNavSession {
  active?: boolean;
  dropAllowed?: boolean;
  destinationDirectory?: string;
}

interface DragNavOptions {
  final?: boolean;
  sourcePath?: string;
}

export type SftpRefreshRemoteFn = (
  path: string,
  options?: { pathLoading?: boolean; preserveEntries?: boolean; suppressError?: boolean },
) => Promise<unknown>;

export function createSftpDragNavigator({
  remotePath,
  remoteParent,
  refreshRemote,
  setDropTargetPath,
  ownsBrowser = () => true,
}: {
  remotePath: { value: string };
  remoteParent: { value: string };
  refreshRemote: SftpRefreshRemoteFn;
  setDropTargetPath: (path: string) => void;
  ownsBrowser?: (browser: Element) => boolean;
}) {
  let enterDirectoryTimer = 0;
  let pendingEnterDirectory = "";
  let navigating = false;
  let lastPoint: { x: number; y: number } | null = null;
  let enteredAt: { x: number; y: number } | null = null;
  let scrollFrame = 0;
  let lastScrollTime = 0;

  function stopScrolling() {
    if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
    lastScrollTime = 0;
  }

  function scrollAtEdge(
    browser: Element,
    y: number,
    session: DragNavSession,
    options: DragNavOptions,
  ): boolean {
    if (navigating || !(browser.scrollHeight > browser.clientHeight)) return false;
    const { top, bottom } = browser.getBoundingClientRect();
    const edge = Math.min(48, browser.clientHeight / 4);
    const distance = Math.min(y - top, bottom - y);
    if (distance >= edge || !edge) return false;
    const direction = y - top < bottom - y ? -1 : 1;
    const max = browser.scrollHeight - browser.clientHeight;
    if (direction < 0 ? browser.scrollTop <= 0 : browser.scrollTop >= max - 0.5) return false;
    if (!scrollFrame) {
      scrollFrame = window.requestAnimationFrame((time) => {
        scrollFrame = 0;
        const point = lastPoint;
        if (!session.active || !point || !ownsBrowser(browser)) return;
        const elapsed = lastScrollTime ? Math.min(40, time - lastScrollTime) : 16;
        lastScrollTime = time;
        const speed = 0.12 + 0.6 * (1 - distance / edge) ** 2;
        browser.scrollTop += direction * Math.max(1, speed * elapsed);
        updateFromPoint(point.x, point.y, session, options);
      });
    }
    return true;
  }

  function clearEnterDirectoryTimer() {
    if (enterDirectoryTimer) {
      window.clearTimeout(enterDirectoryTimer);
      enterDirectoryTimer = 0;
    }
    pendingEnterDirectory = "";
  }

  function reset() {
    stopScrolling();
    lastPoint = null;
    enteredAt = null;
    clearEnterDirectoryTimer();
    setDropTargetPath("");
  }

  function directoryTargetFromPoint(
    x: number,
    y: number,
    options: DragNavOptions,
    session: DragNavSession,
  ) {
    const { element, browser } = browserFromPoint(x, y);
    if (!browser || !ownsBrowser(browser)) {
      stopScrolling();
      return { insideBrowser: false, rowPath: "", directoryPath: "" };
    }

    if (enteredAt && Math.abs(x - enteredAt.x) <= 3 && Math.abs(y - enteredAt.y) <= 3) {
      return { insideBrowser: true, rowPath: "", directoryPath: remotePath.value };
    }
    enteredAt = null;
    // 滚动经过的行不能触发悬停导航。松手时按实际行重新命中。
    if (!options.final && scrollAtEdge(browser, y, session, options)) {
      return { insideBrowser: true, rowPath: "", directoryPath: remotePath.value };
    }
    stopScrolling();
    const row = element?.closest?.(".sftp-row.is-dir[data-path]") as HTMLElement | null;
    if (!row || !browser.contains(row)) {
      return { insideBrowser: true, rowPath: "", directoryPath: remotePath.value };
    }

    if (row.classList.contains("sftp-parent-row")) {
      return {
        insideBrowser: true,
        rowPath: row.dataset.path || "",
        directoryPath: remoteParent.value || row.dataset.path || remotePath.value,
      };
    }

    const rowPath = row.dataset.path || "";
    if (options.sourcePath && isSameOrChildPath(rowPath, options.sourcePath)) {
      return { insideBrowser: false, rowPath: "", directoryPath: "" };
    }

    return { insideBrowser: true, rowPath, directoryPath: rowPath || remotePath.value };
  }

  async function enterDirectory(path: string, session: DragNavSession) {
    if (!session?.active) return;
    if (navigating) return;
    if (normalizeRemotePath(path) === normalizeRemotePath(remotePath.value)) return;
    navigating = true;
    try {
      const loaded = await refreshRemote(path, {
        pathLoading: true,
        preserveEntries: true,
        suppressError: true,
      });
      if (loaded && session.active && session.dropAllowed) {
        // 列表换页后鼠标下面可能变成“..”或另一目录，移动前保持当前目录为落点。
        enteredAt = lastPoint;
        clearEnterDirectoryTimer();
        session.destinationDirectory = remotePath.value;
        setDropTargetPath("");
        await nextTick();
      }
    } finally {
      navigating = false;
    }
  }

  function scheduleEnterDirectory(path: string, session: DragNavSession) {
    if (navigating || !session?.active || !path) return;
    const normalizedTarget = normalizeRemotePath(path);
    const normalizedCurrent = normalizeRemotePath(remotePath.value);
    if (normalizedTarget === normalizedCurrent) {
      clearEnterDirectoryTimer();
      return;
    }
    if (pendingEnterDirectory === normalizedTarget) return;

    clearEnterDirectoryTimer();
    pendingEnterDirectory = normalizedTarget;
    enterDirectoryTimer = window.setTimeout(() => {
      enterDirectoryTimer = 0;
      pendingEnterDirectory = "";
      enterDirectory(path, session);
    }, ENTER_DIRECTORY_DELAY_MS);
  }

  function updateFromPoint(
    x: number,
    y: number,
    session: DragNavSession,
    options: DragNavOptions = {},
  ) {
    if (!session?.active) return { insideBrowser: false, rowPath: "", directoryPath: "" };

    lastPoint = { x, y };
    const target = directoryTargetFromPoint(x, y, options, session);
    if (!target.insideBrowser) {
      enteredAt = null;
      session.dropAllowed = false;
      setDropTargetPath("");
      clearEnterDirectoryTimer();
      return target;
    }

    session.dropAllowed = true;
    session.destinationDirectory = target.directoryPath || remotePath.value;
    setDropTargetPath(target.rowPath || "");

    if (target.rowPath && target.directoryPath) {
      scheduleEnterDirectory(target.directoryPath, session);
    } else {
      clearEnterDirectoryTimer();
    }

    return target;
  }

  return {
    reset,
    updateFromPoint,
  };
}
