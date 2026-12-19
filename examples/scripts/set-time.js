// ==XTermScript==
// @name        更改时间
// @author      xterm
// @description 以本机当前 Unix 时间戳执行 date -s @<时间戳>
// @homepage    https://github.com/Rockytkg/XTerm
// @updateURL   https://raw.githubusercontent.com/Rockytkg/XTerm/main/examples/scripts/set-time.js
// @version     1.1.0
// ==/XTermScript==

/* global xterm */

// 命令从脚本发出到设备真正执行 date -s 的链路与进程启动延迟（毫秒）。
// 按实际链路微调：本机/局域网 SSH 通常为数毫秒，串口或跨公网可适当增大。
const EXECUTION_LATENCY_MS = 10;

function currentEpochMs() {
  // performance.timeOrigin + performance.now() 提供亚毫秒精度，避免 Date.now() 的整数毫秒截断。
  if (typeof performance === "object" && performance && typeof performance.now === "function") {
    return performance.timeOrigin + performance.now();
  }
  return Date.now();
}

// 在发送前的最后一刻取时间，并补偿传输与执行延迟；保留毫秒小数。
const totalMs = Math.round(currentEpochMs() + EXECUTION_LATENCY_MS);
const seconds = Math.floor(totalMs / 1000);
const millis = String(totalMs % 1000).padStart(3, "0");

await xterm.sendLine(`date -s @${seconds}.${millis}`);
