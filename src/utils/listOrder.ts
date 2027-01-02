export function sameOrder<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

// 拖拽期间列表可能变化。忽略过期和重复的 ID，未参与拖拽的项保持相对顺序。
export function normalizeOrder<T>(order: readonly T[] | null | undefined, ids: Iterable<T>): T[] {
  const remaining = new Set(ids);
  const result: T[] = [];
  if (Array.isArray(order)) {
    for (const id of order) {
      if (remaining.delete(id)) result.push(id);
    }
  }
  return result.concat([...remaining]);
}
