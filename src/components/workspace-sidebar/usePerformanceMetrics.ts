import { computed, shallowRef, watch } from "vue";
import type { Ref } from "vue";
import { ArrowDown, ArrowUp, Cpu, HardDrive, MemoryStick } from "@lucide/vue";
import { formatBytes, formatRate } from "../../utils/formatBytes.ts";
import type { FormatRateOptions } from "../../utils/formatBytes.ts";
import { boundedPercent, formatDuration, formatPercent } from "./performanceFormatters.ts";

type Translate = (key: string, params?: Record<string, unknown>) => string;

interface PerformanceMetricsProps {
  activeConnection?: { id?: string } | null;
  runtimeMetrics?: Record<string, unknown> | null;
}

interface MetricsSnapshot extends Record<string, unknown> {
  unavailable?: boolean;
  cpuReady?: boolean;
  cpuPercent?: number | null;
  cpuUserPercent?: number | null;
  cpuSystemPercent?: number | null;
  cpuIowaitPercent?: number | null;
  cpuStealPercent?: number | null;
  memoryPercent?: number | null;
  diskPercent?: number | null;
  diskInodePercent?: number | null;
  latencyMs?: number | null;
  memoryUsed?: number | null;
  memoryTotal?: number | null;
  memoryAvailable?: number | null;
  swapTotal?: number | null;
  swapUsed?: number | null;
  networkRxRate?: number | null;
  networkTxRate?: number | null;
  diskReadRate?: number | null;
  diskWriteRate?: number | null;
  loadAverage?: unknown;
  processCount?: number | null;
  threadCount?: number | null;
  uptimeSeconds?: number | null;
}

type RateSample = [number | null, number | null];

const NETWORK_RATE_OPTIONS: FormatRateOptions = {
  invalidPlaceholder: "—",
  negativePlaceholder: "—",
  subByteLabel: "<1 B/s",
  precisionThreshold: 100,
  roundBeforeScale: true,
};

function formatIoRate(value: unknown): string {
  return value == null ? "-" : formatRate(value);
}

function usageText(used: unknown, total: unknown): string {
  return total && used != null ? `${formatBytes(used)} / ${formatBytes(total)}` : "-";
}

export function usePerformanceMetrics(
  props: PerformanceMetricsProps,
  t: Translate,
  locale: Ref<string>,
) {
  const metrics = computed(() => (props.runtimeMetrics || {}) as MetricsSnapshot);
  const integerFormatter = computed(() => new Intl.NumberFormat(locale.value));
  function formatInteger(value: unknown): string {
    const number = value == null ? NaN : Number(value);
    return Number.isFinite(number) ? integerFormatter.value.format(number) : "-";
  }

  const runtimeUnavailable = computed(() => !!metrics.value.unavailable);
  const latencyMs = computed(() => metrics.value.latencyMs);

  const statCards = computed(() => {
    const m = metrics.value;
    const cpu = m.cpuReady === false ? null : boundedPercent(m.cpuPercent);
    const memory = boundedPercent(m.memoryPercent);
    const disk = boundedPercent(m.diskPercent);
    return [
      {
        id: "cpu",
        icon: Cpu,
        tone: "accent",
        label: t("overview.runtime.cpu"),
        value: formatPercent(cpu),
        meter: cpu,
        hint: `usr ${formatPercent(m.cpuUserPercent)} / sys ${formatPercent(m.cpuSystemPercent)}`,
      },
      {
        id: "memory",
        icon: MemoryStick,
        tone: "success",
        label: t("overview.runtime.memory"),
        value: formatPercent(memory),
        meter: memory,
        hint: usageText(m.memoryUsed, m.memoryTotal),
      },
      {
        id: "disk",
        icon: HardDrive,
        tone: "warning",
        label: t("overview.runtime.disk"),
        value: formatPercent(disk),
        meter: disk,
        hint: usageText(m.diskUsed, m.diskTotal),
      },
    ];
  });

  const samples = shallowRef<RateSample[]>([]);
  watch(
    [
      (): string | undefined => props.activeConnection?.id,
      (): MetricsSnapshot | null | undefined =>
        props.runtimeMetrics as MetricsSnapshot | null | undefined,
    ],
    ([id, current], [previousId]) => {
      if (id !== previousId || !current || current.unavailable) samples.value = [];
      if (!current || current.unavailable) return;
      const pair: RateSample = [current.networkRxRate ?? null, current.networkTxRate ?? null];
      if (pair.every((rate) => rate == null)) {
        samples.value = [];
        return;
      }
      samples.value = [...samples.value.slice(-29), pair];
    },
    { immediate: true },
  );

  // 两个方向共用最近 30 次采样的峰值刻度，便于比较实际吞吐量。
  const peak = computed(() => {
    let max = 1;
    for (const pair of samples.value) {
      for (const rate of pair) {
        if (typeof rate === "number" && Number.isFinite(rate) && rate > max) max = rate;
      }
    }
    return max;
  });
  function trend(direction: 0 | 1): string {
    let command = "M";
    let path = "";
    samples.value.forEach((pair, index) => {
      const rate = pair[direction];
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
        command = "M";
        return;
      }
      const x = 298 - (samples.value.length - index - 1) * 10;
      const y = 29 - (rate / peak.value) * 26;
      path += `${command}${x} ${y}h0.1`;
      command = "L";
    });
    return path;
  }

  const networkRates = computed(() => [
    {
      label: t("overview.runtime.receive"),
      icon: ArrowDown,
      path: trend(0),
      tone: "success",
      value: formatRate(metrics.value.networkRxRate ?? undefined, NETWORK_RATE_OPTIONS),
    },
    {
      label: t("overview.runtime.send"),
      icon: ArrowUp,
      path: trend(1),
      tone: "info",
      value: formatRate(metrics.value.networkTxRate ?? undefined, NETWORK_RATE_OPTIONS),
    },
  ]);

  const detailRows = computed(() => {
    const m = metrics.value;
    const load = String(m.loadAverage || "").trim();
    const hasIoRate = m.diskReadRate != null || m.diskWriteRate != null;
    return [
      [t("overview.runtime.load"), load || "-"],
      [t("overview.runtime.uptime"), formatDuration(m.uptimeSeconds, t)],
      [t("overview.runtime.processes"), formatInteger(m.processCount)],
      [t("overview.runtime.threads"), formatInteger(m.threadCount)],
      [
        t("overview.runtime.available"),
        m.memoryAvailable == null ? "-" : formatBytes(m.memoryAvailable),
      ],
      [t("overview.runtime.swap"), m.swapTotal ? usageText(m.swapUsed, m.swapTotal) : "-"],
      [
        t("overview.runtime.diskIo"),
        hasIoRate ? `↓ ${formatIoRate(m.diskReadRate)} · ↑ ${formatIoRate(m.diskWriteRate)}` : "-",
      ],
      [t("overview.runtime.iowait"), formatPercent(m.cpuIowaitPercent)],
      [t("overview.runtime.steal"), formatPercent(m.cpuStealPercent)],
      [t("overview.runtime.inodes"), formatPercent(m.diskInodePercent)],
    ];
  });

  return {
    detailRows,
    latencyMs,
    networkRates,
    runtimeUnavailable,
    statCards,
  };
}
