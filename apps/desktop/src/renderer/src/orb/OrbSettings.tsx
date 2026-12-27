/** @jsxImportSource react */
import { useEffect, useRef, useState } from "react";
import { DEFAULT_ORB, type OrbAction, type OrbPrefs, type OrbStatus } from "../../../shared/orb.ts";
import { useMediaQuery } from "../state/media.ts";
import { Switch } from "../views/settings/controls.tsx";
import { useMicAvailable, useOrbPrefs } from "./preferences.ts";
import { QuickPanel } from "./QuickPanel.tsx";
import { Sphere } from "./Sphere.tsx";
import "./orb-settings.css";

const styles = { aurora: "Сияние", pearl: "Жемчуг", eclipse: "Затмение", original: "Оригинал" };
const states = { idle: "В покое", working: "Работает", waiting: "Ждёт вас", done: "Готово" };
const question = "Разбери заметки со встречи.";
const response = `На встрече договорились выпустить обновление **в пятницу**. В первую версию войдут быстрый ввод и работа с заметками.

Понедельник
Собрать замечания к макетам и согласовать текст подсказок.

Вторник
Проверить ввод с клавиатуры и перенос длинных сообщений на небольших экранах.

Среда
Дать команде попробовать новую версию. Собрать примеры, где непонятно, что делать дальше.

Четверг
Исправить замечания и повторить проверку в обеих темах.

Пятница
Опубликовать обновление и отправить команде короткую инструкцию.`;

export type OrbView = "input" | "answer" | "menu" | "icon";

function Preview({
  prefs,
  micAvailable,
  view,
  show,
}: {
  prefs: OrbPrefs;
  micAvailable: boolean;
  view: OrbView;
  show: (view: OrbView) => void;
}) {
  const [status, setStatus] = useState<OrbStatus>("idle");
  const [light, setLight] = useState(false);
  const [text, setText] = useState(question);
  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState("");
  const [position, setPosition] = useState({ x: 50, y: 50 });
  const sphere = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const open = view !== "icon";

  const desk = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const width = view === "menu" ? 264 : prefs.width;
  const height =
    view === "answer" || (view === "input" && file)
      ? prefs.height
      : view === "menu"
        ? Math.min(prefs.height, 360)
        : Math.min(prefs.height, 260);
  useEffect(() => {
    const el = desk.current;
    if (!el || !open || typeof ResizeObserver !== "function") return;
    const fit = () =>
      setScale(
        Math.min(
          1,
          (el.clientWidth - 24) / (view === "menu" ? 264 : 620),
          (el.clientHeight - 24) / height,
        ),
      );
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    fit();
    return () => observer.disconnect();
  }, [open, view, height]);
  useEffect(() => {
    setNote("");
    if (!open) return;
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || document.querySelector("dialog.file-viewer[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      show("icon");
      requestAnimationFrame(() => sphere.current?.focus({ preventScroll: true }));
    }
    document.addEventListener("keydown", onEscape, true);
    return () => document.removeEventListener("keydown", onEscape, true);
  }, [open, show]);

  // Никакой связи с рабочей панелью, буфером обмена или системными диалогами.
  function simulate(action: OrbAction) {
    setNote("");
    switch (action) {
      case "input":
      case "menu":
        show(action);
        break;
      case "close":
        show("icon");
        break;
      case "new":
        setText("");
        setFile(null);
        setStatus("idle");
        show("input");
        break;
      case "now":
      case "send":
        setStatus("idle");
        show("answer");
        break;
      case "attach":
        setFile(new File(["Встреча в пятницу"], "Заметки.md"));
        break;
      case "remove":
        setFile(null);
        break;
      case "mic":
      case "paste":
        setText(action === "mic" ? "Напомни, что решили на встрече." : question);
        show("input");
        break;
      case "pause":
        setStatus(status === "paused" ? "idle" : "paused");
        break;
      case "stop":
        setStatus("idle");
        break;
      case "settings":
      case "window":
      case "history":
      case "quit":
      case "copy":
        setNote("В предпросмотре это действие отключено.");
        break;
      default:
        action satisfies never;
    }
  }

  return (
    <div className="orb-demo">
      <div className="orb-line">
        <strong>Предпросмотр</strong>
        {open && <span>{Math.round(scale * 100)}%</span>}
        <button type="button" className="btn btn--ghost" onClick={() => setLight(!light)}>
          {light ? "Тёмный фон" : "Светлый фон"}
        </button>
      </div>
      <div ref={desk} className="orb-desk" data-theme={light ? "light" : "dark"} data-open={open}>
        <div className="orb-demo-track" hidden={open}>
          <button
            ref={sphere}
            type="button"
            className="orb-sample"
            aria-label="Плавающая Луна"
            aria-expanded={open}
            style={{
              width: prefs.size,
              height: prefs.size,
              left: `${position.x}%`,
              top: `${position.y}%`,
            }}
            onPointerDown={(e) => {
              if (e.button !== 0 || open) return;
              drag.current = { x: e.clientX, y: e.clientY, moved: false };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              const start = drag.current;
              if (!start || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
              if (!start.moved && Math.hypot(e.clientX - start.x, e.clientY - start.y) <= 4) return;
              start.moved = true;
              const bounds = e.currentTarget.parentElement?.getBoundingClientRect();
              if (!bounds) return;
              const percent = (n: number, total: number) =>
                Math.max(0, Math.min(100, (100 * n) / total));
              setPosition({
                x: percent(e.clientX - bounds.left, bounds.width),
                y: percent(e.clientY - bounds.top, bounds.height),
              });
            }}
            onClick={(e) => {
              if (e.detail && drag.current?.moved) return;
              show("input");
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              show("menu");
            }}
          >
            <Sphere prefs={prefs} status={status} />
          </button>
        </div>
        {open && (
          <div className="orb-example" style={{ width, zoom: scale }}>
            <QuickPanel
              preview
              prefs={prefs}
              status={view === "answer" ? "done" : status === "paused" ? "paused" : "idle"}
              view={view === "menu" ? "menu" : "input"}
              text={text}
              onText={setText}
              files={file ? [file] : []}
              answer={view === "answer" ? response : ""}
              micAvailable={micAvailable}
              onAction={simulate}
            />
          </div>
        )}
      </div>
      {!open ? (
        <div className="orb-options">
          {Object.entries(states).map(([key, label]) => (
            <button
              type="button"
              key={key}
              aria-pressed={key === status}
              onClick={() => setStatus(key as OrbStatus)}
            >
              {label}
            </button>
          ))}
        </div>
      ) : (
        <div className="orb-options">
          <button type="button" aria-pressed={view === "input"} onClick={() => show("input")}>
            Ввод
          </button>
          <button type="button" aria-pressed={view === "answer"} onClick={() => show("answer")}>
            Ответ
          </button>
          <button type="button" aria-pressed={view === "menu"} onClick={() => show("menu")}>
            Меню
          </button>
        </div>
      )}
      {open && note && (
        <p className="st-hint" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

export function OrbSettings({
  reduceMotion,
  view,
  show,
}: {
  reduceMotion: boolean;
  view: OrbView | "window";
  show: (view: OrbView) => void;
}) {
  const [saved, save] = useOrbPrefs();
  const micAvailable = useMicAvailable();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)") || reduceMotion;
  const [draft, setDraft] = useState<Partial<Omit<OrbPrefs, "enabled" | "autoCollapse">>>({});
  if (view === "window") return null;
  const prefs = { ...saved, ...draft };
  const dirty = Object.keys(draft).some(
    (key) => prefs[key as keyof OrbPrefs] !== saved[key as keyof OrbPrefs],
  );

  function range(
    key: "size" | "glow" | "intensity" | "width" | "height" | "rows",
    label: string,
    min: number,
    max: number,
    step = 1,
  ) {
    const unit = key === "rows" ? "стр." : key === "glow" || key === "intensity" ? "%" : "пкс";
    return (
      <label className="st-field">
        <span className="orb-line">
          {label}
          <span>
            {prefs[key]} {unit}
          </span>
        </span>
        <input
          aria-label={label}
          type="range"
          min={min}
          max={max}
          step={step}
          value={prefs[key]}
          disabled={key === "intensity" && (!prefs.motion || reduced)}
          onInput={(e) => {
            const value = e.currentTarget.valueAsNumber;
            setDraft((prev) => ({ ...prev, [key]: value }));
            if (key === "height") show("answer");
            if (key === "rows" || (key === "width" && view === "menu")) show("input");
          }}
        />
      </label>
    );
  }

  return (
    <section aria-label="Плавающая Луна">
      <div className="orb-layout">
        <div className="orb-controls">
          {view === "icon" ? (
            <>
              <Switch
                label="Показывать плавающую Луну"
                checked={saved.enabled}
                hint="Сверните окно в Луну, чтобы открывать быстрый ввод поверх других приложений."
                onChange={(enabled) => save({ ...saved, enabled })}
              />
              {saved.enabled && (
                <>
                  <Switch
                    label="Сворачивать в Луну при переходе в другое приложение"
                    checked={saved.autoCollapse}
                    onChange={(autoCollapse) => save({ ...saved, autoCollapse })}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => window.luna.orbCommand?.({ type: "collapse" })}
                  >
                    Свернуть в Луну
                  </button>
                </>
              )}

              <fieldset className="st-group">
                <legend className="st-label">Оформление</legend>
                <div className="orb-options">
                  {Object.entries(styles).map(([style, label]) => (
                    <button
                      key={style}
                      type="button"
                      aria-pressed={prefs.style === style}
                      onClick={() => setDraft({ ...draft, style: style as OrbPrefs["style"] })}
                    >
                      <Sphere
                        prefs={{
                          ...prefs,
                          size: 30,
                          style: style as OrbPrefs["style"],
                          motion: false,
                        }}
                        status="idle"
                      />
                      {label}
                    </button>
                  ))}
                </div>
              </fieldset>
              {range("size", "Размер значка", 44, 112, 4)}
              {range("glow", "Яркость ореола", 0, 100)}
              <Switch
                label="Анимация"
                disabled={reduced}
                checked={prefs.motion}
                onChange={(motion) => setDraft({ ...draft, motion })}
              />
              {reduced && <p className="st-hint">Анимация отключена в настройках движения.</p>}
              {range("intensity", "Интенсивность", 0, 100)}
            </>
          ) : (
            <>
              <strong>Размер окна</strong>
              {range("width", "Ширина окна", 340, 620)}
              {range("height", "Высота окна", 280, 640)}
              <p className="st-hint">
                Короткий ответ занимает только нужное место. Длинный можно прокрутить.
              </p>
              <strong>Поле ввода</strong>
              {range("rows", "Высота поля ввода", 1, 5)}
              <Switch
                label="Показывать кнопку диктовки"
                disabled={!micAvailable}
                checked={prefs.mic}
                onChange={(mic) => setDraft({ ...draft, mic })}
              />
              {!micAvailable && (
                <p className="st-hint">Микрофон недоступен или нет доступа к диктовке.</p>
              )}
            </>
          )}
        </div>
        <Preview
          prefs={{ ...prefs, motion: prefs.motion && !reduced }}
          view={view}
          show={show}
          micAvailable={micAvailable}
        />
      </div>
      <div className="st-actions orb-actions">
        <button
          className="btn btn--primary"
          type="button"
          disabled={!dirty}
          onClick={() => {
            save(prefs);
            setDraft({});
          }}
        >
          Применить
        </button>
        <button className="btn" type="button" disabled={!dirty} onClick={() => setDraft({})}>
          Отменить
        </button>
        <button
          className="btn btn--ghost"
          type="button"
          onClick={() => {
            const { enabled, autoCollapse, ...look } = DEFAULT_ORB;
            setDraft(look);
          }}
        >
          Сбросить вид
        </button>
      </div>
    </section>
  );
}
