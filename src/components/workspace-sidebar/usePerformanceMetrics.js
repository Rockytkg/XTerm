import { computed, shallowRef, watch } from "vue";
import { ArrowDown, ArrowUp, Cpu, HardDrive, MemoryStick } from "@lucide/vue";
import { formatBytes, formatRate as byteRate } from "../../utils/formatBytes";
import {
  boundedPercent,
  formatDuration,
  formatNetworkRate,
  formatPercent,
} from "./performanceFormatters";

function formatRate(value) {
  return value == null ? "-" : byteRate(value);
}

function usageText(used, total) {
  return total && used != null ? `${formatBytes(used)} / ${formatBytes(total)}` : "-";
}

export function usePerformanceMetrics(props, t, locale) {
  const integerFormatter = computed(() => new Intl.NumberFormat(locale.value));
  function formatInteger(value) {
    const number = value == null ? NaN : Number(value);
    return Number.isFinite(number) ? integerFormatter.value.format(number) : "-";
  }

  const runtimeUnavailable = computed(() => !!props.runtimeMetrics?.unavailable);

  const latencyMs = computed(() => props.runtimeMetrics?.latencyMs);

  const cpuPercent = computed(() =>
    props.runtimeMetrics?.cpuReady === false
      ? null
      : boundedPercent(props.runtimeMetrics?.cpuPercent),
  );
  const memoryPercent = computed(() => boundedPercent(props.runtimeMetrics?.memoryPercent));
  const diskPercent = computed(() => boundedPercent(props.runtimeMetrics?.diskPercent));

  const statCards = computed(() => {
    const metrics = props.runtimeMetrics || {};
    return [
      {
        id: "cpu",
        icon: Cpu,
        tone: "accent",
        label: t("overview.runtime.cpu"),
        value: formatPercent(cpuPercent.value),
        meter: cpuPercent.value,
        hint: `usr ${formatPercent(metrics.cpuUserPercent)} / sys ${formatPercent(metrics.cpuSystemPercent)}`,
      },
      {
        id: "memory",
        icon: MemoryStick,
        tone: "success",
        label: t("overview.runtime.memory"),
        value: formatPercent(memoryPercent.value),
        meter: memoryPercent.value,
        hint: usageText(metrics.memoryUsed, metrics.memoryTotal),
      },
      {
        id: "disk",
        icon: HardDrive,
        tone: "warning",
        label: t("overview.runtime.disk"),
        value: formatPercent(diskPercent.value),
        meter: diskPercent.value,
        hint: usageText(metrics.diskUsed, metrics.diskTotal),
      },
    ];
  });

  const samples = shallowRef([]);
  watch(
    [() => props.activeConnection?.id, () => props.runtimeMetrics],
    ([id, metrics], [previousId]) => {
      if (id !== previousId || !metrics || metrics.unavailable) samples.value = [];
      if (!metrics || metrics.unavailable) return;
      const pair = [metrics.networkRxRate, metrics.networkTxRate];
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
        if (Number.isFinite(rate) && rate > max) max = rate;
      }
    }
    return max;
  });
  function trend(direction) {
    let command = "M";
    let path = "";
    samples.value.forEach((pair, index) => {
      const rate = pair[direction];
      if (!Number.isFinite(rate) || rate < 0) {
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
      value: formatNetworkRate(props.runtimeMetrics?.networkRxRate),
    },
    {
      label: t("overview.runtime.send"),
      icon: ArrowUp,
      path: trend(1),
      tone: "info",
      value: formatNetworkRate(props.runtimeMetrics?.networkTxRate),
    },
  ]);

  const detailRows = computed(() => {
    const metrics = props.runtimeMetrics || {};
    const load = String(metrics.loadAverage || "").trim();
    const hasIoRate = metrics.diskReadRate != null || metrics.diskWriteRate != null;
    return [
      [t("overview.runtime.load"), load || "-"],
      [t("overview.runtime.uptime"), formatDuration(metrics.uptimeSeconds, t)],
      [t("overview.runtime.processes"), formatInteger(metrics.processCount)],
      [t("overview.runtime.threads"), formatInteger(metrics.threadCount)],
      [
        t("overview.runtime.available"),
        metrics.memoryAvailable == null ? "-" : formatBytes(metrics.memoryAvailable),
      ],
      [
        t("overview.runtime.swap"),
        metrics.swapTotal ? usageText(metrics.swapUsed, metrics.swapTotal) : "-",
      ],
      [
        t("overview.runtime.diskIo"),
        hasIoRate
          ? `↓ ${formatRate(metrics.diskReadRate)} · ↑ ${formatRate(metrics.diskWriteRate)}`
          : "-",
      ],
      [t("overview.runtime.iowait"), formatPercent(metrics.cpuIowaitPercent)],
      [t("overview.runtime.steal"), formatPercent(metrics.cpuStealPercent)],
      [t("overview.runtime.inodes"), formatPercent(metrics.diskInodePercent)],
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
