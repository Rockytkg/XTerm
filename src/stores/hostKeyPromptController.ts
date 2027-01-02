import { createSessionPromptQueue } from "./sessionPromptQueue.ts";

export type HostKeyPrompt = {
  connectionId: string;
  sessionId: string;
  attemptToken?: number | null;
  openRequestId?: string;
  host?: string;
  port?: string | number;
  algorithm?: string;
  fingerprint?: string;
  [key: string]: unknown;
};

export type HostKeyPromptAnswerMode = "save" | "once" | "cancel";

export function createHostKeyPromptController() {
  const queue = createSessionPromptQueue<HostKeyPrompt>();

  function setPrompt(prompt: Partial<HostKeyPrompt> | null | undefined): boolean {
    if (!prompt?.connectionId || !prompt?.sessionId) return false;
    return queue.enqueue({
      ...prompt,
      connectionId: prompt.connectionId,
      sessionId: prompt.sessionId,
    });
  }

  function answerPrompt(
    mode?: string,
  ): { prompt: HostKeyPrompt; mode: HostKeyPromptAnswerMode } | null {
    const prompt = queue.take();
    if (!prompt) return null;
    const resolvedMode: HostKeyPromptAnswerMode =
      mode === "save" || mode === "once" ? mode : "cancel";
    return { prompt, mode: resolvedMode };
  }

  return {
    answerPrompt,
    cancelPromptForConnection: queue.cancel,
    hostKeyPrompt: queue.current,
    setPrompt,
  };
}

export type HostKeyPromptController = ReturnType<typeof createHostKeyPromptController>;
