/// <reference types="vite/client" />
import type { LowScrambleBridge } from '../electron/bridge-api';

declare global {
  interface Window {
    /** The ONLY privileged surface the renderer has. Injected by the preload's contextBridge. */
    readonly lowscramble: LowScrambleBridge;
  }
}

export {};
