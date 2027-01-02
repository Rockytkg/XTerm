import { computed, shallowReactive, shallowRef } from "vue";
import { normalizeOrder, sameOrder } from "../utils/listOrder.ts";
import type { CatalogConnection, ConnectionListItem } from "./connectionTypes.ts";

function sameShallow(a: CatalogConnection, b: CatalogConnection): boolean {
  const keys = Object.keys(a) as (keyof CatalogConnection)[];
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
}

export function createWorkspaceConnectionCatalog() {
  // 按 ID 追踪读取，修改无关连接时不触发已打开会话重建。
  const records = shallowReactive(new Map<string, CatalogConnection>());
  const profileOrder = shallowRef<string[]>([]);
  const externalOrder = shallowRef<string[]>([]);
  const profileConnections = computed(() =>
    profileOrder.value
      .map((id) => getConnection(id))
      .filter((item): item is CatalogConnection => !!item),
  );
  const connections = computed(() =>
    profileConnections.value.concat(
      externalOrder.value
        .map((id) => getConnection(id))
        .filter((item): item is CatalogConnection => !!item),
    ),
  );

  function getConnection(id: string): CatalogConnection | null {
    return records.get(id) ?? null;
  }

  function patchRecord(id: string, patch: Partial<CatalogConnection>): boolean {
    const current = records.get(id);
    if (!current) return false;
    if (
      Object.keys(patch).every((key) =>
        Object.is(current[key as keyof CatalogConnection], patch[key as keyof CatalogConnection]),
      )
    )
      return false;
    records.set(id, { ...current, ...patch });
    return true;
  }

  function setProfiles(
    profiles: Array<Partial<ConnectionListItem> & { id?: string }> | null | undefined,
  ) {
    const ids = new Set<string>();
    for (const profile of Array.isArray(profiles) ? profiles : []) {
      if (!profile?.id) continue;
      const id = profile.id;
      ids.add(id);
      const next: CatalogConnection = {
        ...profile,
        id,
        name: profile.name || "",
        host: profile.host || "",
        user: profile.user || "",
        protocol: profile.protocol || "ssh",
        source: "profile",
        external: false,
      };
      const current = records.get(id);
      if (current && sameShallow(current, next)) continue;
      records.set(id, next);
    }
    for (const id of profileOrder.value) {
      if (!ids.has(id)) records.delete(id);
    }
    const nextProfileOrder = [...ids];
    if (!sameOrder(profileOrder.value, nextProfileOrder)) profileOrder.value = nextProfileOrder;
    const nextExternalOrder = externalOrder.value.filter((id) => !ids.has(id));
    if (!sameOrder(externalOrder.value, nextExternalOrder)) externalOrder.value = nextExternalOrder;
  }

  function reorderProfiles(order: string[]) {
    const previous = profileOrder.value;
    const next = normalizeOrder(order, previous) as string[];
    if (sameOrder(previous, next)) return null;
    profileOrder.value = next;
    return { previous, next };
  }

  function removeProfile(id: string) {
    if (records.get(id)?.external !== false) return;
    profileOrder.value = profileOrder.value.filter((key) => key !== id);
    records.delete(id);
  }

  function upsertExternal(connection: Partial<ConnectionListItem> & { id: string }) {
    if (!connection?.id) return false;
    const current = records.get(connection.id);
    if (current && !current.external) return false;
    records.set(connection.id, {
      ...connection,
      id: connection.id,
      name: connection.name || "",
      host: connection.host || "",
      user: connection.user || "",
      protocol: connection.protocol || "ssh",
      source: "transient",
      external: true,
    });
    if (!current) externalOrder.value = [connection.id, ...externalOrder.value];
    return true;
  }

  function removeExternal(id: string) {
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
