function numeric(value: unknown): number {
  return value == null ? NaN : Number(value);
}

export function boundedPercent(value: unknown): number | null {
  const number = numeric(value);
  return Number.isFinite(number) ? Math.min(100, Math.max(0, number)) : null;
}

export function formatLatency(value: unknown): string {
  const number = numeric(value);
  return Number.isFinite(number) ? `${number.toFixed(1)} ms` : "-";
}

export function formatPercent(value: unknown): string {
  const number = numeric(value);
  return Number.isFinite(number) ? `${number.toFixed(1)}%` : "-";
}

export function formatDuration(
  value: unknown,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  const seconds = numeric(value);
  if (!Number.isFinite(seconds) || seconds < 0) return "-";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  if (days > 0) return t("overview.runtime.daysHours", { days, hours });
  const minutes = Math.floor((seconds % 3600) / 60);
  return t("overview.runtime.hoursMinutes", { hours, minutes });
}
