// 捕获脚本输出到 Web 控制台的日志：脚本日志（xterm.log / console.*）经
// createScriptConsole 直接打印到 console.log/warn/error，本 helper 在
// Node 测试环境中替换这三个方法收集输出行，作为 run.logs 移除后的断言通道。
// 格式化语义与脚本日志一致：字符串原样、其余 JSON 序列化、空格连接。
type ConsoleMethod = "log" | "warn" | "error";

export function captureScriptConsole() {
  const lines: string[] = [];
  const originals = new Map<ConsoleMethod, (...args: any[]) => void>();
  const stringify = (value: unknown): string => {
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  };
  const methods: readonly ConsoleMethod[] = ["log", "warn", "error"];
  for (const method of methods) {
    originals.set(method, console[method]);
    console[method] = (...args: any[]) => {
      // createScriptConsole 把 [脚本名] 前缀作为第一个实参，捕获时剥掉，
      // 使断言直接面向脚本日志内容。
      const scriptArgs =
        args.length > 1 && typeof args[0] === "string" && /^\[[^\]]+\]$/.test(args[0])
          ? args.slice(1)
          : args;
      lines.push(scriptArgs.map(stringify).join(" "));
    };
  }
  return {
    lines,
    restore() {
      for (const [method, original] of originals) console[method] = original;
      originals.clear();
    },
  };
}
