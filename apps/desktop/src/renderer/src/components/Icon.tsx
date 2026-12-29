/** @jsxImportSource react */
import type { ReactElement } from "react";

export type IconName =
  | "paperclip"
  | "download"
  | "send"
  | "pause"
  | "play"
  | "stop"
  | "plus"
  | "search"
  | "chat"
  | "calendar"
  | "automation"
  | "plugin"
  | "tasks"
  | "memory"
  | "journal"
  | "settings"
  | "miniWindow"
  | "collapse"
  | "expand"
  | "trash"
  | "edit"
  | "close"
  | "pin"
  | "sidebar"
  | "moon"
  | "sun"
  | "check"
  | "copy"
  | "alert"
  | "back"
  | "shield"
  | "personal"
  | "info";

/** Контуры иконок в сетке 24×24. Цвет — от текста (currentColor). */
const PATHS: Record<IconName, ReactElement> = {
  paperclip: (
    <path d="M20 11 11 20a6 6 0 0 1-8-9l9-9a4.5 4.5 0 0 1 6 6l-9 9a2.3 2.3 0 0 1-3-3l8-8" />
  ),
  download: <path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" />,
  send: (
    <>
      <path d="M21 3 10.5 13.5" />
      <path d="M21 3 14.5 21l-4-7.5L3 9.5 21 3z" />
    </>
  ),
  pause: <path d="M8 5v14M16 5v14" />,
  play: <path d="M6 5v14l12-7z" />,
  stop: <rect x="6.5" y="6.5" width="11" height="11" rx="2" />,
  plus: <path d="M12 5v14M5 12h14" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.4-4.4" />
    </>
  ),
  chat: <path d="M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.6A7.5 7.5 0 1 1 20 11.5z" />,
  calendar: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="3" />
      <path d="M7 3v4m10-4v4M3 11h18m-13 5h3" />
    </>
  ),
  automation: (
    <>
      <rect x="2" y="9" width="6" height="6" rx="1.5" />
      <rect x="16" y="3" width="6" height="6" rx="1.5" />
      <rect x="16" y="15" width="6" height="6" rx="1.5" />
      <path d="M8 12h4m4-6h-2a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
    </>
  ),
  plugin: (
    <path d="M3 9V5a2 2 0 0 1 2-2h4a3 3 0 1 0 6 0h4a2 2 0 0 1 2 2v4a3 3 0 1 0 0 6v4a2 2 0 0 1-2 2h-4a3 3 0 1 0-6 0H5a2 2 0 0 1-2-2v-4a3 3 0 1 0 0-6Z" />
  ),
  tasks: (
    <>
      <path d="M11 6.5h9M11 12h9M11 17.5h9" />
      <path d="m4 6.5 1.5 1.5L8 5.5M4 12l1.5 1.5L8 11M4 17.5 5.5 19 8 16.5" />
    </>
  ),
  memory: (
    <>
      <path d="m12 3.5 8.5 4.5-8.5 4.5L3.5 8 12 3.5z" />
      <path d="m3.5 12.5 8.5 4.5 8.5-4.5" />
      <path d="m3.5 16.5 8.5 4.5 8.5-4.5" />
    </>
  ),
  journal: (
    <>
      <rect x="5" y="3.5" width="14" height="17" rx="2" />
      <path d="M9 8.5h6M9 12h6M9 15.5h3.5" />
    </>
  ),
  settings: (
    <>
      <path d="M9.7 3.8h4.6l.5 2.1c.5.2 1 .5 1.4.9l2.1-.4 2.3 4-1.5 1.5v1.7l1.5 1.5-2.3 4-2.1-.4c-.4.4-.9.7-1.4.9l-.5 2.1H9.7l-.5-2.1c-.5-.2-1-.5-1.4-.9l-2.1.4-2.3-4 1.5-1.5v-1.7l-1.5-1.5 2.3-4 2.1.4c.4-.4.9-.7 1.4-.9l.5-2.1z" />
      <circle cx="12" cy="12.5" r="3" />
    </>
  ),
  miniWindow: (
    <>
      <path d="M9 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4" />
      <rect x="12" y="13" width="10" height="7" rx="1.5" />
      <path d="m6 8 4 4m-4 0h4V8" />
    </>
  ),
  collapse: <path d="M4 14h6v6M20 10h-6V4M14 10l6.5-6.5M3.5 20.5 10 14" />,
  expand: <path d="M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5" />,
  trash: <path d="M4 7h16M9.5 7V4.5h5V7M6 7l1 13h10l1-13M10 11v5.5M14 11v5.5" />,
  edit: (
    <>
      <path d="M4 20h4L19 9l-4-4L4 16v4z" />
      <path d="m13 7 4 4" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6 6 18" />,
  back: <path d="M15 5.5 8.5 12l6.5 6.5" />,
  pin: <path d="M8 3h8v2l-1 1v5l4 4H5l4-4V6L8 5ZM12 15v7" />,
  sidebar: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M9.5 4.5v15" />
    </>
  ),
  moon: <path d="M19.5 14.5A7.5 7.5 0 1 1 9.5 4.5a6 6 0 0 0 10 10z" />,
  sun: (
    <>
      <circle cx="12" cy="12" r="3.75" />
      <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
    </>
  ),
  alert: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.75v5M12 16.25v.01" />
    </>
  ),
  // запрос решения: щит с отметкой
  shield: (
    <>
      <path d="M12 3.5 19 6.5v5c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9v-5l7-3z" />
      <path d="m9 12 2.2 2.2L15.5 10" />
    </>
  ),
  // «Личное»: звезда-искра
  personal: (
    <path d="M12 3.5c.5 4.4 4.1 8 8.5 8.5-4.4.5-8 4.1-8.5 8.5-.5-4.4-4.1-8-8.5-8.5 4.4-.5 8-4.1 8.5-8.5z" />
  ),
  // сведения о задаче
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5.25M12 7.75v.01" />
    </>
  ),
};

/** Встроенная SVG-иконка. Декоративная: подпись даёт кнопка вокруг неё. */
export function Icon({ name, size = 20 }: { name: IconName; size?: number }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}
