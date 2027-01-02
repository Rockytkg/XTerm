// 数字偏好归一化：非有限值回退到 fallback，否则夹取到 [min, max]，integer 时取整。
export function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const clamped = Math.min(max, Math.max(min, number));
  return integer ? Math.round(clamped) : clamped;
}

export function normalizeNumberPreference(
  target: Record<string, any>,
  key: string,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): void {
  target[key] = clampNumber(target[key], fallback, min, max, integer);
}
