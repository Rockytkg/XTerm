export const WORKSPACE_SIDEBAR_MIN_WIDTH = 280;
export const WORKSPACE_SIDEBAR_MAX_WIDTH = 640;

const SERVICE_SIDEBAR_VIEWS = new Set(["proxy", "file-service"]);
const SESSION_SIDEBAR_VIEWS = new Set(["session", "performance"]);

export function isServiceSidebarView(view: string | null | undefined): boolean {
  return view != null && SERVICE_SIDEBAR_VIEWS.has(view);
}

function isSidebarViewAllowed(view: string | null, hasSession: unknown): boolean {
  if (view === null) return false;
  if (isServiceSidebarView(view)) return true;
  return Boolean(hasSession && SESSION_SIDEBAR_VIEWS.has(view));
}

export function isSidebarOpenForView(
  view: string | null,
  isShellTab: unknown,
  hasSession: unknown,
): boolean {
  return Boolean(isShellTab && view !== null && isSidebarViewAllowed(view, hasSession));
}

export function resolveSidebarToggle(
  currentView: string | null,
  targetView: string | null,
  hasSession: unknown,
): string | null {
  const nextView = currentView === targetView ? null : targetView;
  return isSidebarViewAllowed(nextView, hasSession) ? nextView : null;
}

export function clampWorkspaceSidebarWidth(width: unknown): number | null {
  const value = Number(width);
  if (!Number.isFinite(value)) return null;
  return Math.min(
    WORKSPACE_SIDEBAR_MAX_WIDTH,
    Math.max(WORKSPACE_SIDEBAR_MIN_WIDTH, Math.round(value)),
  );
}
