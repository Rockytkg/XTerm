import { getDocument, GlobalWorkerOptions, AnnotationMode } from "pdfjs-dist";
import type { PDFPageProxy } from "pdfjs-dist";
import workerSrc from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import "pdfjs-dist/web/pdf_viewer.css";

GlobalWorkerOptions.workerSrc = workerSrc;
const assetRoot = import.meta.env.DEV ? "/node_modules/pdfjs-dist" : "/pdfjs";

export interface PdfFindMatches {
  current: number;
  total: number | string;
}

// setDocument(null) 不会结算尚未完成的 firstPagePromise；用 abort 竞态保证关闭预览时链路必定结算释放。
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Preview aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Preview aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function openPdf(
  container: HTMLDivElement,
  url: string,
  signal: AbortSignal,
  updateMatches: (matches: PdfFindMatches) => void,
) {
  // viewer 在模块初始化时读取 pdfjsLib，必须等核心模块加载完成。
  const { EventBus, PDFFindController, PDFLinkService, PDFViewer } =
    await import("pdfjs-dist/web/pdf_viewer.mjs");
  signal.throwIfAborted();
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus });
  linkService.externalLinkEnabled = false;
  const findController = new PDFFindController({ eventBus, linkService });
  // pdfjs 运行时已支持 abortSignal，其 d.ts 尚未声明，通过变量传入避免多余属性报错。
  const viewerOptions = {
    container,
    eventBus,
    linkService,
    findController,
    abortSignal: signal,
    annotationMode: AnnotationMode.ENABLE,
  };
  const viewer = new PDFViewer(viewerOptions);
  linkService.setViewer(viewer);
  const task = getDocument({
    url,
    disableStream: true,
    disableAutoFetch: true,
    rangeChunkSize: 256 * 1024,
    cMapUrl: `${assetRoot}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assetRoot}/standard_fonts/`,
    iccUrl: `${assetRoot}/iccs/`,
    wasmUrl: `${assetRoot}/wasm/`,
  });
  signal.addEventListener(
    "abort",
    () => {
      viewer.setDocument(null);
      void task.destroy();
    },
    { once: true },
  );
  const pdf = await raceAbort(task.promise, signal);
  signal.throwIfAborted();
  linkService.setDocument(pdf);
  viewer.setDocument(pdf);
  const firstPage = await raceAbort<PDFPageProxy>(viewer.firstPagePromise, signal);
  const pageWidth = firstPage.getViewport({ scale: 96 / 72 }).width;
  signal.throwIfAborted();
  const report = ({ matchesCount }: { matchesCount: PdfFindMatches }) =>
    updateMatches(matchesCount);
  eventBus.on("updatefindmatchescount", report, { signal });
  eventBus.on("updatefindcontrolstate", report, { signal });
  return {
    zoom(percent: number, event?: MouseEvent) {
      const fit = Math.min(1, Math.max(1, container.clientWidth - 32) / pageWidth);
      const scale = (percent / 100) * fit;
      if (scale === viewer.currentScale && viewer.currentScaleValue != null) return;
      if (event && scale >= 0.1) {
        viewer.updateScale({
          scaleFactor: scale / viewer.currentScale,
          origin: [event.clientX, event.clientY],
          drawingDelay: 120,
        });
      } else {
        viewer.currentScale = scale;
      }
    },
    find(query: string, direction?: number) {
      eventBus.dispatch("find", {
        query,
        type: direction ? "again" : "",
        findPrevious: (direction ?? 0) < 0,
        highlightAll: true,
      });
    },
  };
}
