import { createWheelAccumulator } from "../../utils/wheelAccumulator.js";

export function clampZoom(percent) {
  return Math.max(25, Math.min(400, percent));
}

// 居中留白切换为滚动溢出时，内容原点也会移动。
export function zoomAtPoint(viewport, content, ratio, event, resize) {
  if (ratio === 1) return resize();
  const rect = viewport.getBoundingClientRect();
  const x = event?.clientX ?? rect.left + viewport.clientWidth / 2;
  const y = event?.clientY ?? rect.top + viewport.clientHeight / 2;
  const before = content.getBoundingClientRect();
  resize();
  const after = content.getBoundingClientRect();
  viewport.scrollBy(
    after.left + (x - before.left) * ratio - x,
    after.top + (y - before.top) * ratio - y,
  );
}

// Word 的滚动区域在 iframe 内，直接绑定实际视口，坐标也使用对应文档的 client 坐标。
export function bindPreviewGestures(viewport, { image, zoom, apply, signal }) {
  const win = viewport.ownerDocument.defaultView;
  let drag;
  let frame;
  let target = zoom.value;
  let origin;
  const wheel = createWheelAccumulator({
    thresholdPx: 50,
    getPageHeightPx: () => 100,
    send(direction, event) {
      if (frame == null) target = zoom.value;
      const next = clampZoom(target - direction * 10);
      if (next === target) return false;
      target = next;
      origin = event;
      frame ??= win.requestAnimationFrame(() => {
        frame = undefined;
        apply(target, origin);
        origin = undefined;
      });
      return true;
    },
  });

  function cancelZoom() {
    if (frame != null) win.cancelAnimationFrame(frame);
    frame = origin = undefined;
    wheel.reset();
  }

  function onWheel(event) {
    if (!event.ctrlKey && !event.metaKey && (!image || event.shiftKey)) return;
    if (!event.deltaY) return;
    event.preventDefault();
    if (!drag) wheel.feed(event);
  }

  function start(event) {
    if (drag || !event.isPrimary || event.pointerType === "touch") return;
    if (event.button !== 1 && (event.button !== 0 || !(image || event.ctrlKey || event.metaKey)))
      return;
    if (
      viewport.scrollWidth <= viewport.clientWidth &&
      viewport.scrollHeight <= viewport.clientHeight
    )
      return;
    event.preventDefault();
    cancelZoom();
    viewport.setPointerCapture(event.pointerId);
    drag = {
      id: event.pointerId,
      x: viewport.scrollLeft + event.clientX,
      y: viewport.scrollTop + event.clientY,
    };
    viewport.style.cursor = "grabbing";
  }

  function move(event) {
    if (event.pointerId !== drag?.id) return;
    viewport.scrollTo(drag.x - event.clientX, drag.y - event.clientY);
  }

  function end(event) {
    if (!drag || (event?.pointerId != null && event.pointerId !== drag.id)) return;
    if (viewport.hasPointerCapture(drag.id)) viewport.releasePointerCapture(drag.id);
    viewport.style.cursor = "";
    drag = undefined;
  }

  viewport.addEventListener("wheel", onWheel, { passive: false, signal });
  viewport.addEventListener("pointerdown", start, { signal });
  viewport.addEventListener("pointermove", move, { signal });
  for (const type of ["lostpointercapture", "pointerup", "pointercancel"]) {
    viewport.addEventListener(type, end, { signal });
  }
  win.addEventListener("blur", end, { signal });
  const onAbort = () => {
    end();
    cancelZoom();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  return cancelZoom;
}
