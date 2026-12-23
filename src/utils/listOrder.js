export function sameOrder(a, b) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

// 拖拽期间列表可能变化。忽略过期和重复的 ID，未参与拖拽的项保持相对顺序。
export function normalizeOrder(order, ids) {
  const remaining = new Set(ids);
  const result = [];
  if (Array.isArray(order)) {
    for (const id of order) {
      if (remaining.delete(id)) result.push(id);
    }
  }
  return result.concat([...remaining]);
}
