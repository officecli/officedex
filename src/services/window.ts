import type { WindowPort } from "../shared/uiPort";

/**
 * What a host has to provide for the window controls to work.
 *
 * Narrower than `WindowPort` on purpose: this is the platform capability, not
 * the UI contract. The composition root supplies the platform controls.
 */
export interface WindowControls {
  onSaveRequested?(listener: () => void): () => void;
  close(): void;
  minimize(): void;
  toggleFullscreen(): void;
  isFullscreen(): boolean;
  /** Returns unsubscribe. */
  onFullscreenChange(listener: (fullscreen: boolean) => void): () => void;
}

export function createWindowService(controls: WindowControls): WindowPort {
  return {
    onSaveRequested: controls.onSaveRequested,
    close: () => controls.close(),
    minimize: () => controls.minimize(),
    toggleFullscreen: () => controls.toggleFullscreen(),
    isFullscreen: () => controls.isFullscreen(),
    onFullscreenChange: (listener) => controls.onFullscreenChange(listener),
  };
}
