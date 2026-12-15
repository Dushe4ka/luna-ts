/** @jsxImportSource react */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  DEFAULT_ORB,
  type OrbAction,
  type OrbCommand,
  type OrbFile,
  type OrbSnapshot,
} from "../../../shared/orb.ts";
import { FILE_ACCEPT } from "../components/useAttachmentDraft.ts";
import { invalidFile } from "./orbMaterial.ts";
import { type Dictation, localEngine, useMicAvailable } from "./preferences.ts";
import { QuickPanel } from "./QuickPanel.tsx";
import { Sphere } from "./Sphere.tsx";
import "./overlay.css";

function command(c: OrbCommand) {
  window.luna.orbCommand?.(c);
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
  const [file, setFile] = useState<OrbFile>();
  const [limit, setLimit] = useState({ width: 0, height: 0 });
  const [error, setError] = useState("");
  const submission = useRef<{ id: string; text: string; file: OrbFile | undefined } | null>(null);
  const [sending, setSending] = useState(false);
  const [listening, listen] = useState(false);
  const mic = useMicAvailable();
  const speech = useRef<Dictation | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const ticket = useRef(0);
  const drag = useRef<{ x: number; y: number; distance: number } | null>(null);
  const isPanel = surface === "panel";
  const { prefs, view, visible } = data;
  const status = data.paused ? "paused" : error ? "error" : sending ? "working" : data.status;
  useEffect(() => {
    const off = window.luna.onOrb?.((event) => {
      if (event.type === "snapshot") {
        const next = event.data;
        if (ticket.current !== next.ticket) {
          ticket.current = next.ticket;
          if (next.paste) setText((s) => s + next.paste);
        }
        setData(next);
      } else if (event.type === "limit") {
        setLimit((prev) =>
          prev.width === event.width && prev.height === event.height
            ? prev
            : { width: event.width, height: event.height },
        );
      } else if (event.type === "problem") {
        submission.current = null;
        setError(event.message);
        setSending(false);
      } else if (event.type === "accepted") {
        const sent = submission.current;
        if (!sent || sent.id !== event.id) return;
        submission.current = null;
        setSending(false);
        if (event.ok) {
          setText((current) => (current === sent.text ? "" : current));
          setFile((current) => (current === sent.file ? undefined : current));
          setError("");
        }
      } else if (event.type === "drop") {
        setFile(event.attachment);
        setError("");
      }
    });
    command({ type: "ready" });
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") command({ type: "close" });
    };
    window.addEventListener("keydown", onEscape);
    return () => {
      off?.();
      window.removeEventListener("keydown", onEscape);
      speech.current?.abort();
    };
  }, []);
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
        width: view === "menu" ? 264 : prefs.width,
        height:
          limit.height && root.offsetHeight >= limit.height
            ? prefs.height
            : Math.ceil(root.offsetHeight),
      });
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    measure();
    const focus = requestAnimationFrame(() =>
      root.querySelector<HTMLElement>(view === "input" ? "textarea" : "button")?.focus(),
    );
    return () => {
      observer.disconnect();
      cancelAnimationFrame(focus);
    };
  }, [isPanel, visible, view, data.ticket, prefs.width, prefs.height, limit.height]);
  const attach = useCallback(
    async (f: File | undefined) => {
      if (!f) return;
      const problem = invalidFile(f);
      if (problem) {
        setError(problem);
        if (!isPanel) command({ type: "fileError", message: problem });
        return;
      }
      try {
        const attachment = { name: f.name, bytes: await f.arrayBuffer() };
        if (isPanel) {
          setFile(attachment);
          setError("");
        } else command({ type: "drop", attachment });
      } catch {
        if (isPanel) setError("Не удалось прочитать файл.");
        else command({ type: "fileError", message: "Не удалось прочитать файл." });
      }
    },
    [isPanel],
  );
  useEffect(() => {
    const over = (event: DragEvent) => event.preventDefault();
    const drop = (event: DragEvent) => {
      event.preventDefault();
      void attach(event.dataTransfer?.files[0]);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [attach]);
  async function act(action: OrbAction) {
    switch (action) {
      case "attach":
        picker.current?.click();
        return;
      case "remove":
        setFile(undefined);
        setError("");
        return;
      case "send": {
        if (sending || data.paused) return;
        setSending(true);
        setError("");
        const id = crypto.randomUUID();
        submission.current = { id, text, file };
        command({ type: "send", id, text, ...(file ? { attachment: file } : {}) });
        return;
      }
      case "copy":
      case "paste":
        try {
          if (action === "copy") await navigator.clipboard.writeText(data.answer);
          else {
            const value = await navigator.clipboard.readText();
            setText((s) => s + value);
          }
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
        setFile(undefined);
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
        title="Нажмите для ввода · Правая кнопка для меню"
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
        maxHeight: limit.height || prefs.height,
        maxWidth: limit.width || screen.availWidth,
      }}
    >
      <input
        type="file"
        hidden
        ref={picker}
        accept={FILE_ACCEPT}
        onChange={(event) => {
          void attach(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      <QuickPanel
        prefs={prefs}
        status={status}
        view={view}
        text={text}
        onText={setText}
        file={file?.name ?? ""}
        answer={error || data.answer}
        micAvailable={mic}
        listening={listening}
        onAction={(action) => void act(action)}
      />
    </div>
  );
}
