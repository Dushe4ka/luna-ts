import { contextBridge } from "electron";
import type { LunaBridge } from "../shared/bridge.ts";

// Заглушка моста: реальные методы появятся в следующих задачах.
const bridge: Partial<LunaBridge> = {};

contextBridge.exposeInMainWorld("luna", bridge);
