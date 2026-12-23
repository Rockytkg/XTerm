import { computed, shallowReactive, shallowRef } from "vue";
import { normalizeOrder, sameOrder } from "../utils/listOrder.js";

export function createWorkspaceConnectionCatalog() {
  // 按 ID 追踪读取，修改无关连接时不触发已打开会话重建。
  const records = shallowReactive(new Map());
  const profileOrder = shallowRef([]);
  const externalOrder = shallowRef([]);
  const profileConnections = computed(() => profileOrder.value.map(getConnection));
  const connections = computed(() =>
    profileConnections.value.concat(externalOrder.value.map(getConnection)),
  );

  function getConnection(id) {
    return records.get(id) ?? null;
  }

  function patchRecord(id, patch) {
    const current = records.get(id);
    if (!current) return false;
    records.set(id, { ...current, ...patch });
    return true;
  }

  function setProfiles(profiles) {
    const ids = new Set();
    for (const profile of Array.isArray(profiles) ? profiles : []) {
      if (!profile?.id) continue;
      ids.add(profile.id);
      records.set(profile.id, { ...profile, source: "profile", external: false });
    }
    for (const id of profileOrder.value) {
      if (!ids.has(id)) records.delete(id);
    }
    profileOrder.value = [...ids];
    externalOrder.value = externalOrder.value.filter((id) => !ids.has(id));
  }

  function reorderProfiles(order) {
    const previous = profileOrder.value;
    const next = normalizeOrder(order, previous);
    if (sameOrder(previous, next)) return null;
    profileOrder.value = next;
    return { previous, next };
  }

  function removeProfile(id) {
    if (records.get(id)?.external !== false) return;
    profileOrder.value = profileOrder.value.filter((key) => key !== id);
    records.delete(id);
  }

  function upsertExternal(connection) {
    if (!connection?.id) return false;
    const current = records.get(connection.id);
    if (current && !current.external) return false;
    records.set(connection.id, { ...connection, source: "transient", external: true });
    if (!current) externalOrder.value = [connection.id, ...externalOrder.value];
    return true;
  }

  function removeExternal(id) {
    if (!records.get(id)?.external) return;
    externalOrder.value = externalOrder.value.filter((key) => key !== id);
    records.delete(id);
  }

  return {
    connections,
    getConnection,
    patchRecord,
    profileConnections,
    removeExternal,
    removeProfile,
    reorderProfiles,
    setProfiles,
    upsertExternal,
  };
}
