export interface ScriptConsole {
  prefix: string;
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

// 脚本日志统一出口:直接打印到 Web 控制台(DevTools),每条带 [脚本名] 前缀。
// 刻意不经过 createLogger/日志体系:脚本日志是高频输出,而运行记录无人消费,
// 写文件既无意义又拖慢执行;渲染与截断交给 DevTools,脚本侧无需额外限流。
export function createScriptConsole(scriptName?: string | null): ScriptConsole {
  const prefix = `[${scriptName || "script"}]`;
  return {
    prefix,
    log: (...args: unknown[]) => console.log(prefix, ...args),
    warn: (...args: unknown[]) => console.warn(prefix, ...args),
    error: (...args: unknown[]) => console.error(prefix, ...args),
  };
}
