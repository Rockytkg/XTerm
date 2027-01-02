import { createLogger } from "../../utils/logger.ts";

const bridgeLogger = createLogger("frontend.scripting.bridge");

export interface ScriptBridge {
  send(data: unknown): boolean;
  getScreenText(): string;
  getBufferText(): string;
  getBufferLines(): string[];
  notifyOutput?(data: string): void;
  onOutput(listener: (data: string) => void): () => void;
}

interface RecordingBridge {
  start(sessionId: string): Promise<string>;
  stop(sessionId: string): Promise<string>;
  isActive(sessionId: string): boolean;
}

interface ScriptBaudRateResult {
  serialPort: string;
  baudRate: number;
  confirmed: boolean;
}

interface SessionControlBridge {
  redetectBaudRate(sessionId: string): Promise<ScriptBaudRateResult>;
}

// 脚本引擎与宿主能力之间的桥注册表：
// - 终端桥：TerminalPanel 为每个终端加载 ScriptBridgeAddon 后按前端会话 id 注册；
//   输出数据经 publishTerminalOutput 喂给对应 addon 的监听器（与渲染同源）。
// - 记录桥：workspaceRecordingController 注册全局适配器，脚本按会话 id 启停记录。
// - 会话控制桥：workspaceSessionController 注册全局适配器，脚本按会话 id 重检
//   串口波特率。
// runner 不直接 import Pinia store / addon 类，保持 node 单测可加载。
const scriptBridges = new Map<string, ScriptBridge>();
let recordingBridge: RecordingBridge | null = null;
let sessionControlBridge: SessionControlBridge | null = null;

export function registerScriptBridge(frontendSessionId: string, bridge: ScriptBridge): () => void {
  if (!frontendSessionId || !bridge) return () => {};
  scriptBridges.set(frontendSessionId, bridge);
  return () => {
    if (scriptBridges.get(frontendSessionId) === bridge) {
      scriptBridges.delete(frontendSessionId);
    }
  };
}

export function getScriptBridge(frontendSessionId: string): ScriptBridge | null {
  return frontendSessionId ? scriptBridges.get(frontendSessionId) || null : null;
}

export function publishTerminalOutput(frontendSessionId: string, data: string): void {
  if (!frontendSessionId || !data) return;
  try {
    getScriptBridge(frontendSessionId)?.notifyOutput?.(data);
  } catch (error) {
    bridgeLogger.warn("output.listener.failed", error);
  }
}

export function registerRecordingBridge(adapter: RecordingBridge): () => void {
  if (!adapter) return () => {};
  recordingBridge = adapter;
  return () => {
    if (recordingBridge === adapter) recordingBridge = null;
  };
}

export function getRecordingBridge(): RecordingBridge | null {
  return recordingBridge;
}

export function registerSessionControlBridge(adapter: SessionControlBridge): () => void {
  if (!adapter) return () => {};
  sessionControlBridge = adapter;
  return () => {
    if (sessionControlBridge === adapter) sessionControlBridge = null;
  };
}

export function getSessionControlBridge(): SessionControlBridge | null {
  return sessionControlBridge;
}
