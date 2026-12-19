import type { CanvasDoc } from "@luna/protocol";
import { createContext, useContext } from "react";
import type { TableReadings } from "../preview/readings.ts";
import type { PreviewSource } from "../preview/sources.ts";

export interface CanvasContextValue {
  sessionId: string;
  readings?: TableReadings;
  docs: CanvasDoc[];
  active: CanvasDoc | null;
  open: (id: string) => void;
  preview?: (source: PreviewSource) => void;
  create: () => void;
  refresh: (autoOpen: boolean) => void;
  prepare: (text: string) => Promise<string>;
  busy: boolean;
}
export const CanvasContext = createContext<CanvasContextValue | null>(null);
export function useCanvas() {
  return useContext(CanvasContext);
}
