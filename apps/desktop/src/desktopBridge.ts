import type { DesktopBridge } from "@t3tools/contracts";

export interface WireGuardStatus {
  interfaces: Array<{
    name: string;
    addresses: string[];
    peers: Array<{ publicKey: string; allowedIps: string[] }>;
  }>;
  recommendedBindIp: string | null;
}

export interface WireGuardPairing {
  url: string;
  deepLink: string;
  qrAscii: string;
  bindIp: string;
  interface: string | null;
}

export interface CanicodeDesktop {
  readonly windowControlsOverlay:
    | (EventTarget & {
        readonly visible: boolean;
        getTitlebarAreaRect(): DOMRect;
      })
    | null;
  openPreviewPlayer(): Window | null;
  savePreviewCapture(bytes: Uint8Array): Promise<void>;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  closeWindow(): Promise<void>;
  setFullscreen(enabled: boolean): Promise<void>;
  setZoomFactor(factor: number): Promise<void>;
  writeClipboardText(text: string): Promise<void>;
  notify(title: string, body: string): Promise<void>;
  getWireGuardStatus(): Promise<WireGuardStatus>;
  getWireGuardPairing(): Promise<WireGuardPairing>;
  startOAuth(state: string, port?: number): Promise<{ id: string; redirectUri: string }>;
  cancelOAuth(id: string): Promise<void>;
  onOAuthCallback(
    listener: (result: { id: string } & ({ callbackUrl: string } | { error: string })) => void,
  ): () => void;
}

export type CanicodeWindow = Window & {
  readonly desktopBridge: DesktopBridge;
  readonly canicodeDesktop: CanicodeDesktop;
};
