function numeric(value) {
  return value == null ? NaN : Number(value);
}

export function boundedPercent(value) {
  const number = numeric(value);
  return Number.isFinite(number) ? Math.min(100, Math.max(0, number)) : null;
}

export function formatLatency(value) {
  return Number.isFinite(numeric(value)) ? `${numeric(value).toFixed(1)} ms` : "-";
}

export function formatPercent(value) {
  return Number.isFinite(numeric(value)) ? `${numeric(value).toFixed(1)}%` : "-";
}

export function formatInteger(value) {
  return Number.isFinite(numeric(value)) ? numeric(value).toLocaleString() : "-";
}

export function formatDuration(value) {
  const seconds = numeric(value);
  if (!Number.isFinite(seconds) || seconds < 0) return "-";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  if (days > 0) return `${days}d ${hours}h`;
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${minutes}m`;
}

export function formatNetworkRate(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes > 0 && bytes < 1) return "<1 B/s";
  const units = ["B/s", "KB/s", "MB/s", "GB/s", "TB/s"];
  let index = 0;
  let rate = bytes;
  while (Math.round(rate) >= 1024 && index < units.length - 1) {
    rate /= 1024;
    index++;
  }
  const digits = index === 0 || rate >= 100 ? 0 : 1;
  return `${rate.toFixed(digits)} ${units[index]}`;
}
