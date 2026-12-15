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
const question = "Разбери заметки со встречи.\nВыдели решения и составь план следующей недели.";
const response = `На встрече договорились выпустить обновление в пятницу. В первую версию войдут быстрый ввод и работа с заметками.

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

type View = "input" | "answer" | "menu" | null;

function Preview({
  prefs,
  micAvailable,
  view,
  show,
}: {
  prefs: OrbPrefs;
  micAvailable: boolean;
  view: View;
  show: (view: View) => void;
}) {
  const [status, setStatus] = useState<OrbStatus>("idle");
  const [light, setLight] = useState(false);
  const [text, setText] = useState(question);
  const [file, setFile] = useState("");
  const [note, setNote] = useState("");
  const [position, setPosition] = useState({ x: 50, y: 50 });
  const sphere = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const open = view !== null;

  useEffect(() => {
    setNote("");
    if (!open) return;
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      show(null);
      sphere.current?.focus({ preventScroll: true });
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
        show(null);
        break;
      case "new":
        setText("");
        setFile("");
        setStatus("idle");
        show("input");
        break;
      case "send":
        setStatus("done");
        show("answer");
        break;
      case "attach":
        setFile("Заметки.md");
        break;
      case "remove":
        setFile("");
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
        <button
          type="button"
          className="btn btn--ghost"
          aria-pressed={light}
          onClick={() => setLight(!light)}
        >
          Светлый фон
        </button>
      </div>
      <div className="orb-desk" data-theme={light ? "light" : "dark"} data-open={open}>
        <div className="orb-demo-track">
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
              show(open ? null : "input");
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
          <div className="orb-example" style={{ width: view === "menu" ? 264 : prefs.width }}>
            <QuickPanel
              preview
              prefs={prefs}
              status={status}
              view={view === "menu" ? "menu" : "input"}
              text={text}
              onText={setText}
              file={file}
              answer={view === "answer" ? response : ""}
              micAvailable={micAvailable}
              onAction={simulate}
            />
          </div>
        )}
      </div>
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
      <div className="orb-options">
        <button
          type="button"
          aria-pressed={view === "input" || view === "answer"}
          onClick={() => show(view === "input" || view === "answer" ? null : "input")}
        >
          Показать панель
        </button>
        <button
          type="button"
          aria-pressed={view === "menu"}
          onClick={() => show(view === "menu" ? null : "menu")}
        >
          Показать меню
        </button>
      </div>
      {open && note && (
        <p className="st-hint" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

export function OrbSettings({ reduceMotion }: { reduceMotion: boolean }) {
  const [saved, save] = useOrbPrefs();
  const micAvailable = useMicAvailable();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)") || reduceMotion;
  const [draft, setDraft] = useState<Partial<Omit<OrbPrefs, "enabled" | "autoCollapse">>>({});
  const [view, show] = useState<View>(null);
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
            if (key === "width" || key === "rows") show(view === "answer" ? view : "input");
          }}
        />
      </label>
    );
  }

  return (
    <section className="orb-settings" aria-label="Плавающая Луна">
      <h3 className="st-title">Плавающая Луна</h3>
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
      <div className="orb-layout">
        <Preview
          prefs={{ ...prefs, motion: prefs.motion && !reduced }}
          view={view}
          show={show}
          micAvailable={micAvailable}
        />
        <div className="orb-controls">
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
                  {label}
                </button>
              ))}
            </div>
          </fieldset>
          {range("size", "Размер значка", 44, 112, 4)}
          {range("glow", "Яркость ореола", 0, 100)}
          <Switch
            label="Анимация"
            checked={prefs.motion}
            onChange={(motion) => setDraft({ ...draft, motion })}
          />
          {reduced && <p className="st-hint">Анимация отключена в настройках движения.</p>}
          {range("intensity", "Интенсивность", 0, 100)}
          <strong>Размеры панели</strong>
          <div className="orb-options">
            <button type="button" aria-pressed={view === "input"} onClick={() => show("input")}>
              Ввод
            </button>
            <button type="button" aria-pressed={view === "answer"} onClick={() => show("answer")}>
              Ответ
            </button>
          </div>
          {range("width", "Ширина окна", 340, 620)}
          {range("height", "Высота окна", 280, 640)}
          {range("rows", "Высота поля ввода", 1, 5)}
          <Switch
            label="Показывать кнопку диктовки"
            checked={prefs.mic}
            onChange={(mic) => setDraft({ ...draft, mic })}
          />
          {!micAvailable && (
            <p className="st-hint">Микрофон недоступен или нет доступа к диктовке.</p>
          )}
          <div className="st-actions">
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
        </div>
      </div>
    </section>
  );
}
