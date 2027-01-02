declare module "@novnc/novnc" {
  export interface NoVncCredentials {
    username?: string;
    password?: string;
  }

  export interface NoVncEventMap {
    connect: CustomEvent<Record<string, never>>;
    desktopname: CustomEvent<{ name?: string }>;
    credentialsrequired: CustomEvent<{ types?: string[] }>;
    securityfailure: CustomEvent<{ reason?: string }>;
    clipboard: CustomEvent<{ text?: string }>;
    disconnect: CustomEvent<{ clean?: boolean }>;
  }

  export interface NoVncRfb {
    viewOnly: boolean;
    qualityLevel: number;
    compressionLevel: number;
    resizeSession: boolean;
    scaleViewport: boolean;
    clipViewport: boolean;
    sendCredentials(credentials: NoVncCredentials): void;
    clipboardPasteFrom(text: string): void;
    sendCtrlAltDel(): void;
    disconnect(): void;
    addEventListener<K extends keyof NoVncEventMap>(
      type: K,
      listener: (event: NoVncEventMap[K]) => void,
    ): void;
  }

  export interface NoVncRfbConstructor {
    new (
      target: HTMLElement,
      url: string,
      options?: { credentials?: NoVncCredentials; shared?: boolean },
    ): NoVncRfb;
  }

  const RFB: NoVncRfbConstructor;
  export default RFB;
}
