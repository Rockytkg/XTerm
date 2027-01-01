const UNITS = ["B", "KB", "MB", "GB", "TB"];

/**
 * 将字节数格式化为可读字符串。
 * @param {number} value - 待格式化的字节数
 * @returns {string} 格式化结果，如 "1.5 GB"、"0 B"，输入无效或负数时为 "-"
 */
export function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes === 0) return "0 B";

  let normalized = bytes;
  let unit = 0;
  while (normalized >= 1024 && unit < UNITS.length - 1) {
    normalized /= 1024;
    unit += 1;
  }
  const precision = normalized >= 10 || unit === 0 ? 0 : 1;
  return `${normalized.toFixed(precision)} ${UNITS[unit]}`;
}

/**
 * 将字节速率格式化为可读字符串。
 * @param {number} value - 每秒字节数
 * @returns {string} 格式化结果，如 "1.5 MB/s"；非有限输入为 "-"（负数会得到 "-/s"）
 */
export function formatRate(value) {
  return Number.isFinite(Number(value)) ? `${formatBytes(value)}/s` : "-";
}
