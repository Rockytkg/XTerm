//! 单条 SSH exec 通道循环采样，脚本由单引号包裹，内部使用 POSIX sh 双引号。

pub(super) const SAMPLE_INTERVAL_SECONDS: u64 = 1;
/// 每 N 个采样块附带一次高成本明细（磁盘容量、inode、进程数）。
pub(super) const DETAIL_SAMPLE_EVERY: u32 = 5;
/// 采样块结束分隔符。取值保证不会出现在任何 key=value 输出行里，
/// Rust 侧按它切分流；若远端输出被截断，残余块会因缺少分隔符而被丢弃。
pub(super) const SAMPLE_BLOCK_DELIMITER: &str = "@@xterm-metrics-block-end@@";

pub(super) fn runtime_metrics_stream_command() -> String {
    format!(
        "XTERM_METRICS_INTERVAL={} XTERM_METRICS_DETAIL_EVERY={} XTERM_METRICS_DELIMITER='{}' LC_ALL=C sh -c '{}'",
        SAMPLE_INTERVAL_SECONDS,
        DETAIL_SAMPLE_EVERY,
        SAMPLE_BLOCK_DELIMITER,
        RUNTIME_METRICS_STREAM_SCRIPT
    )
}

pub(super) fn runtime_metrics_script_version() -> &'static str {
    "2026-12-19.1"
}

const RUNTIME_METRICS_STREAM_SCRIPT: &str = r#"
xterm_metrics_sample() {
  if [ -r /proc/stat ]; then
    read cpu user nice system idle iowait irq softirq steal rest < /proc/stat
    echo "cpu_user=$user"
    echo "cpu_nice=$nice"
    echo "cpu_system=$system"
    echo "cpu_idle=$idle"
    echo "cpu_iowait=$iowait"
    echo "cpu_irq=$irq"
    echo "cpu_softirq=$softirq"
    echo "cpu_steal=$steal"
  elif command -v sysctl >/dev/null 2>&1; then
    set -- $(sysctl -n kern.cp_time 2>/dev/null)
    if [ "$#" -ge 5 ]; then
      echo "cpu_user=$1"
      echo "cpu_nice=$2"
      echo "cpu_system=$3"
      echo "cpu_irq=$4"
      echo "cpu_idle=$5"
    fi
  fi
  # 同一 awk 处理所有可读文件。显式输出十进制整数，避免大计数器被转成科学计数法。
  set --
  for file in /proc/meminfo /proc/loadavg /proc/uptime /proc/net/dev /proc/diskstats; do
    if [ -r "$file" ]; then set -- "$@" "$file"; fi
  done
  if [ "$#" -gt 0 ]; then
    awk "
      /^MemTotal:/ { print \"memory_total_kib=\" \$2 }
      /^MemFree:/ { print \"memory_free_kib=\" \$2 }
      /^Buffers:/ { print \"memory_buffers_kib=\" \$2 }
      /^Cached:/ { print \"memory_cached_kib=\" \$2 }
      /^SReclaimable:/ { print \"memory_sreclaimable_kib=\" \$2 }
      /^MemAvailable:/ { print \"memory_available_kib=\" \$2 }
      /^SwapTotal:/ { print \"swap_total_kib=\" \$2 }
      /^SwapFree:/ { print \"swap_free_kib=\" \$2 }
      FILENAME == \"/proc/loadavg\" {
        print \"load=\" \$1 \" \" \$2 \" \" \$3
        if (split(\$4, tasks, \"/\") == 2) print \"thread_count=\" tasks[2]
      }
      FILENAME == \"/proc/uptime\" { print \"uptime_seconds=\" int(\$1) }
      FILENAME == \"/proc/net/dev\" && FNR > 2 && \$0 !~ /^[[:space:]]*lo:/ {
        sub(/^.*:/, \"\", \$0)
        if (NF >= 16) { rx += \$1; tx += \$9; net = 1 }
      }
      FILENAME == \"/proc/diskstats\" && \$3 ~ /^(sd[a-z]+|hd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme[0-9]+n[0-9]+|mmcblk[0-9]+|md[0-9]+)$/ {
        r += \$6; w += \$10; disk = 1
      }
      END {
        if (net) printf \"network_rx_bytes=%.0f\\nnetwork_tx_bytes=%.0f\\n\", rx, tx
        if (disk) printf \"disk_read_sectors=%.0f\\ndisk_write_sectors=%.0f\\n\", r, w
      }
    " "$@" 2>/dev/null
  fi
  if [ ! -r /proc/meminfo ]; then
    if command -v free >/dev/null 2>&1; then
      free -b 2>/dev/null | awk "/^Mem:/ { print \"memory_total=\" \$2; print \"memory_used=\" \$3; exit }"
    else
      vm_stat 2>/dev/null | awk "
        /page size of/ { print \"vm_page_size=\" \$8 }
        /Pages free/ { gsub(/\\./, \"\", \$3); print \"vm_pages_free=\" \$3 }
        /Pages active/ { gsub(/\\./, \"\", \$3); print \"vm_pages_active=\" \$3 }
        /Pages inactive/ { gsub(/\\./, \"\", \$3); print \"vm_pages_inactive=\" \$3 }
        /Pages speculative/ { gsub(/\\./, \"\", \$3); print \"vm_pages_speculative=\" \$3 }
        /Pages wired/ { gsub(/\\./, \"\", \$4); print \"vm_pages_wired=\" \$4 }"
    fi
  fi
  if [ ! -r /proc/loadavg ]; then
    uptime 2>/dev/null | sed -n "s/.*load average[s]*: /load=/p"
  fi
  if [ ! -r /proc/net/dev ] && command -v netstat >/dev/null 2>&1; then
    netstat -ibn 2>/dev/null | awk "NR > 1 && \$1 !~ /^lo/ { rx += \$7; tx += \$10 } END { print \"network_rx_bytes=\" rx + 0; print \"network_tx_bytes=\" tx + 0 }"
  fi
  if [ ! -r /proc/uptime ]; then
    sysctl -n kern.boottime 2>/dev/null | sed -n "s/.*sec = \\([0-9][0-9]*\\).*/\\1/p" | awk "{ print \"uptime_seconds=\" systime() - \$1 }"
  fi
  if [ $((xterm_metrics_i % XTERM_METRICS_DETAIL_EVERY)) -eq 0 ]; then
    capacity=$(df -Pk / 2>/dev/null | awk "NR==2 { print \"disk_total_kib=\" \$2; print \"disk_used_kib=\" \$3; print \"disk_available_kib=\" \$4 }")
    df -Pi / 2>/dev/null | awk "NR==2 { gsub(/%/, \"\", \$5); print \"disk_inode_percent=\" \$5; exit }"
    if [ -d /proc ]; then
      set -- /proc/[0-9]*
      if [ -d "$1" ]; then echo "process_count=$#"; fi
    else
      ps -ax 2>/dev/null | awk "NR > 1 { count++ } END { print \"process_count=\" count + 0 }"
    fi
  fi
  printf "%s\n" "$capacity"
}
xterm_metrics_i=0
while true; do
  xterm_metrics_sample
  echo "$XTERM_METRICS_DELIMITER" || break
  xterm_metrics_i=$((xterm_metrics_i + 1))
  sleep "${XTERM_METRICS_INTERVAL:-1}" || break
done
"#;
