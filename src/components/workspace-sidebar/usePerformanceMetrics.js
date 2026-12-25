import { computed, shallowRef, watch } from "vue";
import { ArrowDown, ArrowUp, Cpu, HardDrive, MemoryStick } from "@lucide/vue";
import { formatBytes, formatRate } from "../../utils/formatBytes";
import {
  boundedPercent,
  formatDuration,
  formatNetworkRate,
  formatPercent,
} from "./performanceFormatters";

function formatIoRate(value) {
  return value == null ? "-" : formatRate(value);
}

function usageText(used, total) {
  return total && used != null ? `${formatBytes(used)} / ${formatBytes(total)}` : "-";
}

export function usePerformanceMetrics(props, t, locale) {
  const metrics = computed(() => props.runtimeMetrics || {});
  const integerFormatter = computed(() => new Intl.NumberFormat(locale.value));
  function formatInteger(value) {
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
      value: formatNetworkRate(metrics.value.networkRxRate),
    },
    {
      label: t("overview.runtime.send"),
      icon: ArrowUp,
      path: trend(1),
      tone: "info",
      value: formatNetworkRate(metrics.value.networkTxRate),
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
