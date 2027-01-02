import { ref } from "vue";

const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
const motionActive = ref(!reducedMotion?.matches);

function updateMotion(event: MediaQueryListEvent) {
  motionActive.value = !event.matches;
}

reducedMotion?.addEventListener("change", updateMotion);
if (import.meta.hot) {
  import.meta.hot.dispose(() => reducedMotion?.removeEventListener("change", updateMotion));
}

export function motionEnabled(): boolean {
  return motionActive.value;
}

function readMotionToken(name: string, fallback: string): string {
  if (typeof getComputedStyle !== "function" || typeof document === "undefined") return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

export function readMotionDurationMs(name: string, fallbackMs: number): number {
  const value = readMotionToken(name, "");
  const match = /^([\d.]+)(ms|s)$/.exec(value);
  if (!match) return fallbackMs;
  const amount = Number.parseFloat(match[1]);
  return match[2] === "s" ? amount * 1000 : amount;
}

// sortablejs 的拖拽位移时长/缓动以 CSS motion token（styles/tokens.scss）为
// 单一来源，运行时读取；token 调整后无需同步 JS 常量。
export function getSortableMotion() {
  return {
    animation: motionEnabled() ? readMotionDurationMs("--motion-duration-base", 110) : 0,
    easing: readMotionToken("--motion-ease", "cubic-bezier(0.25, 0.1, 0.25, 1)"),
  };
}
