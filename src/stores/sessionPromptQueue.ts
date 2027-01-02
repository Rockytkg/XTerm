import { ref } from "vue";
import type { Ref } from "vue";

export type SessionPromptIdentity = {
  connectionId: string;
  sessionId?: string;
};

export function createSessionPromptQueue<T extends SessionPromptIdentity>() {
  const current = ref(null) as Ref<T | null>;
  const waiting = new Map<string, T>();

  function keyOf(prompt: SessionPromptIdentity): string {
    return prompt.sessionId || prompt.connectionId;
  }

  function enqueue(prompt: T): boolean {
    const id = keyOf(prompt);
    const active = current.value;
    if (!active || keyOf(active) === id) {
      current.value = prompt;
    } else {
      waiting.set(id, prompt);
    }
    return true;
  }

  function take(): T | null {
    const prompt = current.value;
    const next = waiting.keys().next().value;
    current.value = next !== undefined ? (waiting.get(next) ?? null) : null;
    if (next !== undefined) waiting.delete(next);
    return prompt;
  }

  function cancel(connectionId: string, sessionId = ""): boolean {
    const matches = (item: T | undefined) =>
      item?.connectionId === connectionId && (!sessionId || item.sessionId === sessionId);
    let removed = false;
    for (const [id, item] of waiting) {
      if (matches(item)) {
        waiting.delete(id);
        removed = true;
      }
    }
    if (!matches(current.value ?? undefined)) return removed;
    take();
    return true;
  }

  return { current, enqueue, take, cancel };
}
