import { ref } from "vue";

export function createSessionPromptQueue() {
  const current = ref(null);
  const waiting = new Map();

  function enqueue(prompt) {
    const id = prompt.sessionId || prompt.connectionId;
    const active = current.value;
    if (!active || (active.sessionId || active.connectionId) === id) {
      current.value = prompt;
    } else {
      waiting.set(id, prompt);
    }
    return true;
  }

  function take() {
    const prompt = current.value;
    const next = waiting.keys().next().value;
    current.value = waiting.get(next) ?? null;
    waiting.delete(next);
    return prompt;
  }

  function cancel(connectionId, sessionId = "") {
    const matches = (item) =>
      item?.connectionId === connectionId && (!sessionId || item.sessionId === sessionId);
    let removed = false;
    for (const [id, item] of waiting) {
      if (matches(item)) removed = waiting.delete(id);
    }
    if (!matches(current.value)) return removed;
    take();
    return true;
  }

  return { current, enqueue, take, cancel };
}
