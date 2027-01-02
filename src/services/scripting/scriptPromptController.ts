import { ref } from "vue";

export interface ScriptPromptField {
  key: string;
  label?: string;
  type?: string;
  defaultValue?: unknown;
  required?: boolean;
  pattern?: string;
  [key: string]: unknown;
}

export interface ScriptPromptData {
  kind: string;
  scriptName?: string;
  title?: string;
  message?: string;
  defaultValue?: string;
  fields?: ScriptPromptField[];
  errorMessage?: string;
  html?: boolean;
  required?: boolean;
  pattern?: string;
  type?: string;
  [key: string]: unknown;
}

export interface ScriptPromptRequest extends ScriptPromptData {
  runId?: string;
}

export interface ScriptPromptState extends ScriptPromptData {
  requestId: number;
}

interface PendingScriptPrompt {
  request: ScriptPromptRequest;
  requestId: number;
  resolve: (value: unknown) => void;
}

// 脚本交互弹窗：脚本里的 input/confirm/alert 都变成 Promise，
// 由 AppShell 挂载的 ScriptPromptDialog 解决。多个脚本并发弹窗时按 FIFO 排队。
export const scriptPrompt = ref<ScriptPromptState | null>(null);

const pendingPrompts: PendingScriptPrompt[] = [];
let activePrompt: PendingScriptPrompt | null = null;
let nextPromptId = 0;

function showNextPrompt(): void {
  if (activePrompt || !pendingPrompts.length) return;
  const nextPrompt = pendingPrompts.shift();
  if (!nextPrompt) return;
  activePrompt = nextPrompt;
  const { runId: _runId, ...publicRequest } = activePrompt.request;
  scriptPrompt.value = {
    ...publicRequest,
    requestId: activePrompt.requestId,
  };
}

export function requestScriptPrompt(request: ScriptPromptRequest): Promise<unknown> {
  return new Promise((resolve) => {
    pendingPrompts.push({
      request: { ...request },
      requestId: ++nextPromptId,
      resolve,
    });
    showNextPrompt();
  });
}

export function resolveScriptPrompt(
  value: unknown,
  requestId: number | undefined = scriptPrompt.value?.requestId,
): boolean {
  if (!activePrompt || activePrompt.requestId !== requestId) return false;
  const prompt = activePrompt;
  activePrompt = null;
  scriptPrompt.value = null;
  prompt.resolve(value);
  showNextPrompt();
  return true;
}

export function cancelScriptPrompts(runId?: string | null): number {
  if (!runId) return 0;
  let cancelled = 0;
  const retained: PendingScriptPrompt[] = [];
  for (const prompt of pendingPrompts) {
    if (prompt.request.runId === runId) {
      cancelled += 1;
      prompt.resolve(null);
    } else {
      retained.push(prompt);
    }
  }
  pendingPrompts.splice(0, pendingPrompts.length, ...retained);

  if (activePrompt?.request.runId === runId) {
    cancelled += 1;
    resolveScriptPrompt(null, activePrompt.requestId);
  }
  return cancelled;
}
