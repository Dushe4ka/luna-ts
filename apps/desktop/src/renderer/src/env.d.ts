/// <reference types="vite/client" />

import type { LunaBridge } from "../../shared/bridge.ts";

declare global {
  interface Window {
    /** Мост preload (`contextBridge.exposeInMainWorld("luna", …)`). */
    readonly luna: LunaBridge;
  }
}
