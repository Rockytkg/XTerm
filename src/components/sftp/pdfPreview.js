import { getDocument, GlobalWorkerOptions, AnnotationMode } from "pdfjs-dist";
import workerSrc from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import "pdfjs-dist/web/pdf_viewer.css";

GlobalWorkerOptions.workerSrc = workerSrc;
const assetRoot = import.meta.env.DEV ? "/node_modules/pdfjs-dist" : "/pdfjs";

export async function openPdf(container, url, signal, updateMatches) {
  // viewer 在模块初始化时读取 pdfjsLib，必须等核心模块加载完成。
  const { EventBus, PDFFindController, PDFLinkService, PDFViewer } =
    await import("pdfjs-dist/web/pdf_viewer.mjs");
  signal.throwIfAborted();
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus });
  linkService.externalLinkEnabled = false;
  const findController = new PDFFindController({ eventBus, linkService });
  const viewer = new PDFViewer({
    container,
    eventBus,
    linkService,
    findController,
    abortSignal: signal,
    annotationMode: AnnotationMode.ENABLE,
  });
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
  signal.addEventListener("abort", () => {
    viewer.setDocument(null);
    void task.destroy();
  });
  const pdf = await task.promise;
  signal.throwIfAborted();
  linkService.setDocument(pdf);
  viewer.setDocument(pdf);
  const firstPage = await viewer.firstPagePromise;
  const pageWidth = firstPage.getViewport({ scale: 96 / 72 }).width;
  signal.throwIfAborted();
  eventBus.on("updatefindmatchescount", ({ matchesCount }) => updateMatches(matchesCount));
  eventBus.on("updatefindcontrolstate", ({ matchesCount }) => updateMatches(matchesCount));
  return {
    zoom(percent) {
      const fit = Math.min(1, Math.max(1, container.clientWidth - 32) / pageWidth);
      viewer.currentScale = (percent / 100) * fit;
    },
    find(query, direction) {
      eventBus.dispatch("find", {
        query,
        type: direction ? "again" : "",
        findPrevious: direction < 0,
        highlightAll: true,
      });
    },
  };
}
