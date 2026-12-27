import type { Citation, MessageQueue, TurnAuthor, ViewedSource } from "@luna/protocol";
import type { QueueControl, QueueView } from "@luna/react";

export const MAIN_AUTHOR: TurnAuthor = { ref: { scope: "builtin", id: "main" }, name: "Основной" };
export type OrbSpeakers = { lead: TurnAuthor; author?: TurnAuthor };
export type OrbProfileResult =
  | { options: (TurnAuthor & { key: string; disabled: boolean; active: boolean })[] }
  | { error: string; openChat?: boolean }
  | { applied: true };
export interface OrbPrefs {
  enabled: boolean;
  autoCollapse: boolean;
  style: "aurora" | "pearl" | "eclipse" | "original";
  size: number;
  glow: number;
  motion: boolean;
  intensity: number;
  width: number;
  height: number;
  rows: number;
  mic: boolean;
}
export const DEFAULT_ORB: OrbPrefs = {
  enabled: false,
  autoCollapse: false,
  style: "aurora",
  size: 64,
  glow: 65,
  motion: true,
  intensity: 55,
  width: 496,
  height: 440,
  rows: 1,
  mic: true,
};
export function orbPrefs(value: unknown): OrbPrefs {
  const p = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  function number(key: keyof OrbPrefs, min: number, max: number) {
    const v = p[key];
    return typeof v === "number" && Number.isFinite(v)
      ? Math.max(min, Math.min(max, Math.round(v)))
      : Number(DEFAULT_ORB[key]);
  }
  return {
    enabled: p.enabled === true,
    autoCollapse: p.autoCollapse === true,
    style:
      p.style === "pearl" || p.style === "eclipse" || p.style === "original" ? p.style : "aurora",
    size: number("size", 44, 112),
    glow: number("glow", 0, 100),
    motion: p.motion !== false,
    intensity: number("intensity", 0, 100),
    width: number("width", 340, 620),
    height: number("height", 280, 640),
    rows: number("rows", 1, 5),
    mic: p.mic !== false,
  };
}
export type OrbStatus = "idle" | "working" | "waiting" | "done" | "error" | "paused";
export type OrbAction =
  | "send"
  | "now"
  | "attach"
  | "remove"
  | "mic"
  | "paste"
  | "close"
  | "menu"
  | "input"
  | "settings"
  | "window"
  | "history"
  | "pause"
  | "quit"
  | "new"
  | "copy"
  | "stop";
export interface QuickProps {
  queue?: QueueView | undefined;
  onQueue?: (action: QueueControl) => void;
  onRefreshQueue?: () => void;
  sending?: boolean;
  viewedSources?: readonly ViewedSource[] | undefined;
  citations?: readonly Citation[] | undefined;
  onSource?: ((citation: ViewedSource) => void) | undefined;
  prefs: OrbPrefs;
  status: OrbStatus;
  view: "input" | "menu";
  text: string;
  onText: (s: string) => void;
  files: readonly File[];
  answer: string;
  micAvailable: boolean;
  speakers?: OrbSpeakers | undefined;
  panelVisible?: boolean;
  onProfiles?: (key?: string) => Promise<OrbProfileResult>;
  preview?: boolean;
  listening?: boolean;
  onAction: (action: OrbAction, index?: number) => void;
}
export type OrbSnapshot = {
  viewedSources?: readonly ViewedSource[] | undefined;
  citations?: readonly Citation[] | undefined;
  speakers?: OrbSpeakers | undefined;
  prefs: OrbPrefs;
  status: OrbStatus;
  answer: string;
  view: "input" | "menu";
  paste: string;
  ticket: number;
  visible: boolean;
  paused: boolean;
};
export type OrbCommand =
  | { type: "firstRun"; wizard: boolean }
  | { type: "configure"; prefs: OrbPrefs }
  | {
      type:
        | "collapse"
        | "ready"
        | "close"
        | "menu"
        | "input"
        | "settings"
        | "window"
        | "quit"
        | "new"
        | "stop"
        | "paste"
        | "pause";
    }
  | { type: "history"; sourceId?: string }
  | { type: "resize"; width: number; height: number }
  | { type: "move"; dx: number; dy: number }
  | { type: "chatReady"; ready: boolean }
  | { type: "fileError"; message: string }
  | {
      type: "report";
      viewedSources?: readonly ViewedSource[] | undefined;
      citations?: readonly Citation[] | undefined;
      answer: string;
      status: OrbStatus;
      speakers?: OrbSpeakers;
    }
  | { type: "refreshProfile" }
  | { type: "profiles"; request: string; key?: string }
  | { type: "profileResult"; request: string; result: OrbProfileResult }
  | { type: "pasteMain"; text: string }
  | {
      type: "send";
      id: string;
      text: string;
      attachments: OrbFile[];
      now?: boolean;
      expectedMode?: MessageQueue["mode"];
      sessionId?: string;
    }
  | { type: "queueState"; view: QueueView | null }
  | { type: "queueRefresh" }
  | { type: "queueAction"; sessionId: string; action: QueueControl }
  | { type: "drop"; attachments: OrbFile[] }
  | { type: "accepted"; id: string; ok: boolean };
export type OrbFile = { name: string; bytes: ArrayBuffer };
export type OrbEvent =
  | OrbCommand
  | { type: "problem"; message: string }
  | { type: "limit"; width: number; height: number }
  | { type: "snapshot"; data: OrbSnapshot };
export const ORB_IPC = { command: "luna:orb:command", event: "luna:orb:event" };
export const MAX_ORB_FILE = 25 * 1024 * 1024;
export const MAX_ORB_FILES = 10;
export const MAX_ORB_TOTAL = 100 * 1024 * 1024;
