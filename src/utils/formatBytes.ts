const UNITS = ["B", "KB", "MB", "GB", "TB"];
const RATE_UNITS = ["B/s", "KB/s", "MB/s", "GB/s", "TB/s"];

export interface FormatRateOptions {
  /** 非有限输入的占位文本，默认 "-" */
  invalidPlaceholder?: string;
  /** 负数的占位文本；未设置时沿用 formatBytes 的 "-/s" 行为 */
  negativePlaceholder?: string;
  /** 0 < value < 1 时的替代文案，如 "<1 B/s" */
  subByteLabel?: string;
  /** 小数位数降为 0 的数值阈值，默认 10 */
  precisionThreshold?: number;
  /** 单位进位前是否先四舍五入，默认 false */
  roundBeforeScale?: boolean;
}

/** 将字节数格式化为可读字符串；输入无效或为负数时返回 "-" */
export function formatBytes(value: unknown): string {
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

/** 将字节速率格式化为可读字符串；默认非有限输入返回 "-"，负数返回 "-/s" */
export function formatRate(value: unknown, options: FormatRateOptions = {}): string {
  const bytes = Number(value);
  if (!Number.isFinite(bytes)) return options.invalidPlaceholder ?? "-";
  if (bytes < 0) {
    return options.negativePlaceholder !== undefined
      ? options.negativePlaceholder
      : `${formatBytes(value)}/s`;
  }
  if (bytes > 0 && bytes < 1 && options.subByteLabel !== undefined) {
    return options.subByteLabel;
  }

  let rate = bytes;
  let unit = 0;
  while (
    (options.roundBeforeScale ? Math.round(rate) : rate) >= 1024 &&
    unit < RATE_UNITS.length - 1
  ) {
    rate /= 1024;
    unit += 1;
  }
  const precisionThreshold = options.precisionThreshold ?? 10;
  const digits = unit === 0 || rate >= precisionThreshold ? 0 : 1;
  return `${rate.toFixed(digits)} ${RATE_UNITS[unit]}`;
}
