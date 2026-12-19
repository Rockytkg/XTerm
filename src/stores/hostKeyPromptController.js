import { createSessionPromptQueue } from "./sessionPromptQueue.js";

export function createHostKeyPromptController() {
  const queue = createSessionPromptQueue();

  function setPrompt(prompt) {
    if (!prompt?.connectionId || !prompt?.sessionId) return false;
    return queue.enqueue({ ...prompt });
  }

  function answerPrompt(mode) {
    const prompt = queue.take();
    if (!prompt) return null;
    return { prompt, mode: ["save", "once"].includes(mode) ? mode : "cancel" };
  }

  return {
    answerPrompt,
    cancelPromptForConnection: queue.cancel,
    hostKeyPrompt: queue.current,
    setPrompt,
  };
}
