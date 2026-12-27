/** @jsxImportSource react */

import type { QueueView } from "@luna/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  DEFAULT_ORB,
  MAX_ORB_FILES,
  MAX_ORB_TOTAL,
  type OrbAction,
  type OrbCommand,
  type OrbFile,
  type OrbProfileResult,
  type OrbSnapshot,
} from "../../../shared/orb.ts";
import { useDraftRecovery } from "../components/DraftRecovery.tsx";
import { FILE_ACCEPT } from "../components/useAttachmentDraft.ts";
import { invalidFile } from "./orbMaterial.ts";
import { type Dictation, localEngine, useMicAvailable } from "./preferences.ts";
import { orbStatusLabel, QuickPanel } from "./QuickPanel.tsx";
import { Sphere } from "./Sphere.tsx";
import "./overlay.css";

// Резерв под плавное затухание тени входит в размер нативного окна.
const gutter = 16;

function command(c: OrbCommand) {
  window.luna.orbCommand?.(c);
}
function requestProfiles(key?: string): Promise<OrbProfileResult> {
  return new Promise((resolve) => {
    const request = crypto.randomUUID();
    const off = window.luna.onOrb?.((event) => {
      if (event.type !== "profileResult" || event.request !== request) return;
      off?.();
      clearTimeout(timer);
      resolve(event.result);
    });
    const timer = setTimeout(() => {
      off?.();
      resolve({ error: "Нет ответа. Проверьте подключение к Luna." });
    }, 10000);
    command({ type: "profiles", request, ...(key ? { key } : {}) });
  });
}
function encodeFiles(files: File[]): Promise<OrbFile[]> {
  return Promise.all(
    files.map(async (file) => ({ name: file.name, bytes: await file.arrayBuffer() })),
  );
}

function validate(files: File[]) {
  if (files.length > MAX_ORB_FILES) return "К одному сообщению можно прикрепить до 10 файлов.";
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_ORB_TOTAL)
    return "Общий размер вложений не должен превышать 100 МиБ.";
  for (const file of files) {
    const problem = invalidFile(file);
    if (problem) return `${file.name} — ${problem}`;
  }
  return "";
}

function transferFiles(data: DataTransfer | null) {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  if (!files.length) {
    for (const item of data.items ?? []) {
      const f = item.kind === "file" ? item.getAsFile() : null;
      if (f) files.push(f);
    }
  }
  return files;
}

const initial: OrbSnapshot = {
  prefs: DEFAULT_ORB,
  status: "idle",
  view: "input",
  answer: "",
  visible: false,
  ticket: 0,
  paste: "",
  paused: false,
};

export function Overlay({ surface }: { surface: "orb" | "panel" }) {
  const [data, setData] = useState(initial);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const draftFiles = useRef<File[]>([]);
  const replaceFiles = useCallback((next: File[]) => {
    draftFiles.current = next;
    setFiles(next);
  }, []);
  const appendFiles = useCallback(
    (incoming: File[]) => {
      const next = [...draftFiles.current, ...incoming];
      const problem = validate(next);
      setError(problem);
      if (!problem) replaceFiles(next);
    },
    [replaceFiles],
  );
  const [limit, setLimit] = useState({ width: 0, height: 0 });
  const [error, setError] = useState("");
  const submission = useRef<{ id: string; text: string; files: File[] } | null>(null);
  const [sending, setSending] = useState(false);
  const [queue, setQueue] = useState<QueueView | null>(null);
  const [listening, listen] = useState(false);
  const mic = useMicAvailable();
  const speech = useRef<Dictation | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const ticket = useRef(0);
  const drag = useRef<{ x: number; y: number; distance: number } | null>(null);
  const isPanel = surface === "panel";
  const { prefs, view, visible } = data;
  const { recover, recovery } = useDraftRecovery(text, setText, sending);
  const status = data.paused
    ? "paused"
    : data.status === "waiting"
      ? "waiting"
      : sending || data.status === "working"
        ? "working"
        : error
          ? "error"
          : data.status;
  useEffect(() => {
    const off = window.luna.onOrb?.((event) => {
      if (event.type === "queueState") {
        setQueue(event.view);
      } else if (event.type === "snapshot") {
        const next = event.data;
        if (ticket.current !== next.ticket) {
          ticket.current = next.ticket;
          if (isPanel && next.visible && next.view === "input") command({ type: "refreshProfile" });
          if (next.paste) setText((s) => s + next.paste);
        }
        setData(next);
      } else if (event.type === "limit") {
        setLimit((prev) =>
          prev.width === event.width && prev.height === event.height
            ? prev
            : { width: event.width, height: event.height },
        );
      } else if (event.type === "fileError") {
        setError(event.message);
      } else if (event.type === "problem") {
        const sent = submission.current;
        if (sent) recover(sent.text);
        submission.current = null;
        setError(event.message);
        setSending(false);
      } else if (event.type === "accepted") {
        const sent = submission.current;
        if (!sent || sent.id !== event.id) return;
        submission.current = null;
        setSending(false);
        if (event.ok) {
          replaceFiles(draftFiles.current.filter((file) => !sent.files.includes(file)));
        } else {
          recover(sent.text);
        }
      } else if (event.type === "drop") {
        appendFiles(event.attachments.map((f) => new File([f.bytes], f.name)));
      }
    });
    command({ type: "ready" });
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) command({ type: "close" });
    };
    window.addEventListener("keydown", onEscape);
    return () => {
      off?.();
      window.removeEventListener("keydown", onEscape);
      speech.current?.abort();
    };
  }, [appendFiles, replaceFiles, isPanel, recover]);
  useEffect(() => {
    if (!visible || !mic || view === "menu" || !prefs.mic) speech.current?.abort();
  }, [visible, mic, view, prefs.mic]);
  useLayoutEffect(() => {
    if (!visible || !isPanel || !data.ticket) return;
    const root = wrap.current;
    if (!root) return;
    const measure = () =>
      command({
        type: "resize",
        width: (view === "menu" ? 264 : prefs.width) + 2 * gutter,
        height:
          limit.height && root.offsetHeight >= limit.height
            ? prefs.height + 2 * gutter
            : Math.ceil(root.offsetHeight),
      });
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    measure();
    const focus = requestAnimationFrame(() =>
      root.querySelector<HTMLElement>(view === "input" ? ".oq-prompt textarea" : "button")?.focus(),
    );
    return () => {
      observer.disconnect();
      cancelAnimationFrame(focus);
    };
  }, [isPanel, visible, view, data.ticket, prefs.width, prefs.height, limit.height]);
  useEffect(() => {
    const over = (event: DragEvent) => event.preventDefault();
    const drop = async (event: DragEvent) => {
      event.preventDefault();
      const incoming = transferFiles(event.dataTransfer);
      if (!incoming.length) return;
      if (isPanel) {
        appendFiles(incoming);
        return;
      }
      const problem = validate(incoming);
      if (problem) {
        command({ type: "fileError", message: problem });
        return;
      }
      try {
        command({ type: "drop", attachments: await encodeFiles(incoming) });
      } catch {
        command({ type: "fileError", message: "Не удалось прочитать файл." });
      }
    };
    const paste = (event: ClipboardEvent) => {
      if (!isPanel || view !== "input") return;
      const incoming = transferFiles(event.clipboardData);
      if (!incoming.length) return;
      event.preventDefault();
      appendFiles(incoming);
      wrap.current?.querySelector<HTMLElement>(".oq-prompt textarea")?.focus();
    };
    window.addEventListener("paste", paste);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("paste", paste);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [appendFiles, isPanel, view]);
  async function act(action: OrbAction, index?: number) {
    switch (action) {
      case "attach":
        picker.current?.click();
        return;
      case "remove":
        replaceFiles(files.filter((_, i) => i !== index));
        setError("");
        return;
      case "now":
      case "send": {
        if (submission.current || data.paused) return;
        const snapshot = queue?.queue;
        const target = snapshot
          ? { sessionId: snapshot.sessionId, expectedMode: snapshot.mode }
          : {};
        setSending(true);
        setError("");
        const id = crypto.randomUUID();
        submission.current = { id, text, files };
        // Ответ может прийти уже после начала следующего черновика.
        setText("");
        try {
          const attachments = files.length ? await encodeFiles(files) : [];
          if (submission.current?.id === id)
            command({
              type: "send",
              id,
              text,
              attachments,
              ...(action === "now" ? { now: true } : {}),
              ...target,
            });
        } catch {
          if (submission.current?.id !== id) return;
          submission.current = null;
          setSending(false);
          recover(text);
          setError("Не удалось прочитать вложение. Добавьте файл заново.");
        }
        return;
      }
      case "paste":
        wrap.current?.querySelector<HTMLElement>(".oq-prompt textarea")?.focus();
        command({ type: "paste" });
        return;
      case "copy":
        try {
          await navigator.clipboard.writeText(data.answer);
        } catch {
          setError("Буфер обмена недоступен.");
        }
        return;
      case "mic": {
        if (speech.current) {
          speech.current.abort();
          return;
        }
        const Engine = localEngine();
        if (!Engine || !mic || !prefs.mic) return;
        try {
          const recognizer = new Engine();
          recognizer.lang = "ru-RU";
          recognizer.processLocally = true;
          recognizer.onresult = (e) => {
            const words = e.results[0]?.[0]?.transcript;
            if (words) setText((s) => (s ? `${s} ${words}` : words));
          };
          recognizer.onerror = () => setError("Диктовка остановлена. Проверьте микрофон.");
          recognizer.onend = () => {
            listen(false);
            speech.current = null;
          };
          recognizer.start();
          speech.current = recognizer;
          listen(true);
        } catch {
          setError("Не удалось начать диктовку.");
        }
        return;
      }
      case "new":
        setText("");
        replaceFiles([]);
        setError("");
        break;
    }
    command({ type: action });
  }
  if (!isPanel)
    return (
      <button
        type="button"
        className="orb-trigger"
        aria-label="Плавающая Луна"
        aria-description={orbStatusLabel[status]}
        title={`${orbStatusLabel[status]} · Нажмите для ввода · Правая кнопка для меню`}
        onPointerDown={(e) => {
          if (e.button === 0) {
            drag.current = { x: e.screenX, y: e.screenY, distance: 0 };
            e.currentTarget.setPointerCapture(e.pointerId);
          }
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const dx = e.screenX - d.x,
            dy = e.screenY - d.y;
          d.distance += Math.abs(dx) + Math.abs(dy);
          d.x = e.screenX;
          d.y = e.screenY;
          if (d.distance > 4 && (dx || dy)) command({ type: "move", dx, dy });
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onClick={(e) => {
          if (!e.detail || (drag.current?.distance ?? 0) <= 4) command({ type: "input" });
          drag.current = null;
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          drag.current = null;
          command({ type: "menu" });
        }}
      >
        <Sphere prefs={prefs} status={status} />
      </button>
    );
  return (
    <div
      className="orb-wrap"
      ref={wrap}
      style={{
        padding: gutter,
        maxHeight: limit.height || prefs.height + 2 * gutter,
        maxWidth: limit.width || screen.availWidth,
      }}
    >
      <input
        type="file"
        multiple
        hidden
        ref={picker}
        accept={FILE_ACCEPT}
        onChange={(event) => {
          if (event.target.files?.length) appendFiles(Array.from(event.target.files));
          event.target.value = "";
        }}
      />
      <QuickPanel
        prefs={prefs}
        recovery={recovery}
        queue={queue ?? undefined}
        sending={sending}
        onRefreshQueue={() => command({ type: "queueRefresh" })}
        onQueue={(action) => {
          if (queue?.queue && !data.paused)
            command({ type: "queueAction", sessionId: queue.queue.sessionId, action });
        }}
        speakers={data.speakers}
        onProfiles={requestProfiles}
        panelVisible={visible}
        status={status}
        view={view}
        text={text}
        onText={setText}
        files={files}
        answer={error || data.answer}
        viewedSources={error ? undefined : data.viewedSources}
        citations={error ? undefined : data.citations}
        onSource={(citation) => command({ type: "history", sourceId: citation.sourceId })}
        micAvailable={mic}
        listening={listening}
        onAction={(action, index) => void act(action, index)}
      />
    </div>
  );
}
