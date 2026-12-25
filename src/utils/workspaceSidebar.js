export const WORKSPACE_SIDEBAR_MIN_WIDTH = 280;
export const WORKSPACE_SIDEBAR_MAX_WIDTH = 640;

const SERVICE_SIDEBAR_VIEWS = new Set(["proxy", "file-service"]);
const SESSION_SIDEBAR_VIEWS = new Set(["session", "performance"]);

export function isServiceSidebarView(view) {
  return SERVICE_SIDEBAR_VIEWS.has(view);
}

export function isSidebarViewAllowed(view, hasSession) {
  if (isServiceSidebarView(view)) return true;
  return Boolean(hasSession && SESSION_SIDEBAR_VIEWS.has(view));
}

export function isSidebarOpenForView(view, isShellTab, hasSession) {
  return Boolean(isShellTab && isSidebarViewAllowed(view, hasSession));
}

export function resolveSidebarToggle(currentView, targetView, hasSession) {
  const nextView = currentView === targetView ? null : targetView;
  return isSidebarViewAllowed(nextView, hasSession) ? nextView : null;
}

export function clampWorkspaceSidebarWidth(width) {
  const value = Number(width);
  if (!Number.isFinite(value)) return null;
  return Math.min(
    WORKSPACE_SIDEBAR_MAX_WIDTH,
    Math.max(WORKSPACE_SIDEBAR_MIN_WIDTH, Math.round(value)),
  );
}
