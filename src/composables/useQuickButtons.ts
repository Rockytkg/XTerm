import { onScopeDispose } from "vue";
import { createLogger } from "../utils/logger.ts";
import { createRuntimeId } from "../utils/runtimeIds.ts";
import { createResourceList } from "../services/resourceList.ts";
import { normalizeQuickButton } from "../utils/quickButtons.ts";

export { DEFAULT_COLOR, normalizeQuickButton } from "../utils/quickButtons.ts";

const quickButtonsLogger = createLogger("frontend.statusbar.quickButtons");

const quickButtonsPersistence = createResourceList({
  resource: "quickButtons",
  normalize: normalizeQuickButton,
  onLoadError: (error) => quickButtonsLogger.warn("failed to load quick buttons:", error),
  onPersistError: (error) => quickButtonsLogger.warn("failed to persist quick buttons:", error),
});

const buttons = quickButtonsPersistence.items;
const { loadError, writable } = quickButtonsPersistence;
const loadQuickButtons = quickButtonsPersistence.load;

function upsert(
  item:
    | { id?: unknown; name?: unknown; type?: unknown; value?: unknown; color?: unknown }
    | null
    | undefined,
) {
  const next = normalizeQuickButton(item?.id ? item : { ...item, id: createRuntimeId() });
  if (!next) return;
  const list = [...buttons.value];
  const index = list.findIndex((entry) => entry.id === next.id);
  if (index >= 0) list[index] = next;
  else list.push(next);
  buttons.value = list;
  quickButtonsPersistence.schedulePersist();
}

function remove(id: unknown) {
  buttons.value = buttons.value.filter((entry) => entry.id !== id);
  quickButtonsPersistence.schedulePersist();
}

export function useQuickButtons() {
  onScopeDispose(() => {
    quickButtonsPersistence.flushPendingPersist();
  });
  return { buttons, loadError, writable, loadQuickButtons, upsert, remove };
}
