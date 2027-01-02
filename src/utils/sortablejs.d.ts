declare module "sortablejs" {
  export interface SortableOptions {
    animation?: number;
    easing?: string;
    draggable?: string;
    dataIdAttr?: string;
    direction?: string;
    delay?: number;
    delayOnTouchOnly?: boolean;
    touchStartThreshold?: number;
    fallbackClass?: string;
    fallbackTolerance?: number;
    forceFallback?: boolean;
    fallbackOnBody?: boolean;
    scroll?: boolean;
    bubbleScroll?: boolean;
    scrollSensitivity?: number;
    scrollSpeed?: number;
    swapThreshold?: number;
    ghostClass?: string;
    chosenClass?: string;
    dragClass?: string;
    filter?: string;
    preventOnFilter?: boolean;
    disabled?: boolean;
    onChoose?: () => void;
    onUnchoose?: () => void;
    onStart?: (event: unknown) => void;
    onEnd?: (event: unknown) => void | Promise<void>;
  }

  export interface SortableInstance {
    toArray(): string[];
    option(name: string, value?: unknown): unknown;
    sort(order: string[], useAnimation?: boolean): void;
    destroy(): void;
  }

  const Sortable: {
    create(el: HTMLElement, options?: SortableOptions): SortableInstance;
  };
  export default Sortable;
}
