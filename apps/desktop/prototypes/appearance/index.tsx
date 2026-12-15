/** @jsxImportSource react */
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "../../src/renderer/src/styles/tokens.css";
import { ConstellationBackground } from "../../src/renderer/src/components/ConstellationBackground";
import { QuickPanel } from "../../src/renderer/src/orb/QuickPanel";
import { Sphere } from "../../src/renderer/src/orb/Sphere";
import { DEFAULT_ORB, type OrbAction, type OrbPrefs } from "../../src/shared/orb";
import "./style.css";

const defaults = {
  ...DEFAULT_ORB,
  enabled: true,
  theme: "light",
  stars: true,
  density: "medium" as "few" | "medium" | "many",
  still: false,
};
const pages = ["Окно и фон", "Значок", "Быстрая панель"];
const styles = { aurora: "Сияние", pearl: "Жемчуг", eclipse: "Затмение", original: "Оригинал" };
const answer = [
  "**Итоги встречи**",
  "Выпускаем обновление **в пятницу**. До релиза осталось три задачи.",
  "- Согласовать макет с командой.\n- Проверить ввод на небольших экранах.\n- Подготовить заметки к выпуску.",
  "**План на неделю**",
  "В понедельник соберём правки от дизайнеров. Во вторник проверим, как выглядит длинный ответ на небольшом экране.",
  "В среду проведём демонстрацию, в четверг внесём последние правки. В пятницу отправим обновление пользователям.",
  "В четверг проверим установщики и отправим команде ссылки на сборки. Отдельно проверим, как выглядит значок на светлом и тёмном фоне.",
  "После релиза обсудим отзывы на следующей встрече.",
].join("\n\n");

function App() {
  const [page, go] = useState(2);
  const [saved, save] = useState(defaults);
  const [p, set] = useState(saved);
  const [view, show] = useState("Ввод");
  const [text, edit] = useState("Разбери заметки со встречи.");
  const [file, attach] = useState("");
  const [note, say] = useState("");
  const [scale, zoom] = useState(1);
  const [light, background] = useState(false);
  const [status, change] = useState<"idle" | "working" | "done" | "waiting" | "paused">("idle");
  const stage = useRef<HTMLDivElement>(null);
  const dirty = JSON.stringify(saved) !== JSON.stringify(p);
  const dark =
    p.theme === "dark" ||
    (p.theme === "system" && matchMedia("(prefers-color-scheme:dark)").matches);
  const prefs = { ...p, motion: p.motion && !p.still };
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);
  const panelHeight = view === "Ответ" ? p.height : view === "Меню" ? 350 : 250;
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const resize = () =>
      zoom(Math.min(1, (el.clientWidth - 32) / 620, (el.clientHeight - 22) / panelHeight));
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    return () => observer.disconnect();
  }, [panelHeight]);
  function update(delta: Partial<typeof p>) {
    set({ ...p, ...delta });
    say("");
  }
  function tab(n: number) {
    go(n);
    show("Ввод");
    change("idle");
    say("");
  }
  function action(a: OrbAction) {
    say("");
    switch (a) {
      case "send":
        show("Ответ");
        break;
      case "menu":
        show("Меню");
        break;
      case "close":
      case "quit":
        tab(1);
        break;
      case "new":
        edit("");
        attach("");
        show("Ввод");
        break;
      case "input":
        show("Ввод");
        break;
      case "attach":
        attach("Заметки.md");
        break;
      case "remove":
        attach("");
        break;
      case "paste":
        edit("Подготовь план на неделю");
        break;
      case "settings":
        tab(1);
        break;
      case "window":
      case "history":
        tab(0);
        break;
      case "pause":
        change(status === "paused" ? "idle" : "paused");
        show("Ввод");
        break;
      case "copy":
        say("В приложении ответ попадёт в буфер обмена.");
        break;
      default:
        show("Ввод");
    }
  }
  function toggle(
    key: "stars" | "still" | "motion" | "enabled" | "autoCollapse",
    label: string,
    disabled = false,
  ) {
    return (
      <label className="switch">
        {label}
        <input
          type="checkbox"
          role="switch"
          aria-checked={p[key]}
          checked={p[key]}
          disabled={disabled}
          onChange={() => update({ [key]: !p[key] })}
        />
      </label>
    );
  }
  function range(
    key: "size" | "glow" | "intensity" | "width" | "height" | "rows",
    label: string,
    min: number,
    max: number,
    unit: string,
    disabled = false,
  ) {
    return (
      <label className="range">
        <span>
          {label}
          <b>
            {p[key]} {unit}
          </b>
        </span>
        <input
          type="range"
          style={{ backgroundSize: `${(100 * (p[key] - min)) / (max - min)}% 5px, 100% 5px` }}
          aria-label={label}
          min={min}
          max={max}
          step={key === "size" ? 4 : 1}
          value={p[key]}
          disabled={disabled}
          onChange={(e) => {
            update({ [key]: Number(e.target.value) });
            if (key === "height") show("Ответ");
            if (key === "rows" || (key === "width" && view === "Меню")) show("Ввод");
          }}
        />
      </label>
    );
  }
  function options(items: string[], active: string, choose: (s: string) => void) {
    return (
      <div className="seg">
        {items.map((name) => (
          <button
            type="button"
            key={name}
            aria-pressed={name === active}
            onClick={() => choose(name)}
          >
            {name}
          </button>
        ))}
      </div>
    );
  }
  return (
    <main>
      <header>
        <span aria-hidden="true" className="dots">
          ● ● ●
        </span>{" "}
        Luna <span>›</span> Настройки <small>Веб-прототип</small>
      </header>
      <h1>Внешний вид</h1>
      <nav>{options(pages, pages[page], (name) => tab(pages.indexOf(name)))}</nav>
      <div className="layout">
        <section className="controls">
          {page === 0 ? (
            <>
              <h2>Тема окна</h2>
              {options(
                ["Система", "Рассвет", "Ночь"],
                p.theme === "light" ? "Рассвет" : p.theme === "dark" ? "Ночь" : "Система",
                (v) =>
                  update({ theme: v === "Рассвет" ? "light" : v === "Ночь" ? "dark" : "system" }),
              )}
              {toggle("stars", "Фон «Созвездия»")}
              {p.stars && (
                <>
                  <h3>Густота звёзд</h3>
                  {options(
                    ["Редко", "Средне", "Густо"],
                    p.density === "few" ? "Редко" : p.density === "many" ? "Густо" : "Средне",
                    (v) =>
                      update({
                        density: v === "Редко" ? "few" : v === "Густо" ? "many" : "medium",
                      }),
                  )}
                </>
              )}
              {toggle("still", "Меньше движения")}
              <p>Останавливает движение звёзд и анимацию Луны.</p>
            </>
          ) : page === 1 ? (
            <>
              {toggle("enabled", "Показывать плавающую Луну")}
              {toggle("autoCollapse", "Сворачивать при смене приложения", !p.enabled)}
              <div className="styles">
                {Object.entries(styles).map(([k, v]) => (
                  <button
                    type="button"
                    key={k}
                    aria-pressed={p.style === k}
                    onClick={() => update({ style: k as OrbPrefs["style"] })}
                  >
                    <Sphere
                      status="idle"
                      prefs={{ ...p, size: 30, motion: false, style: k as OrbPrefs["style"] }}
                    />
                    {v}
                  </button>
                ))}
              </div>
              {range("size", "Размер значка", 44, 112, "пкс")}
              {range("glow", "Яркость ореола", 0, 100, "%")}
              {toggle("motion", "Анимация", p.still)}
              {p.still ? (
                <p>В разделе «Окно и фон» включено «Меньше движения».</p>
              ) : (
                range("intensity", "Интенсивность", 0, 100, "%", !p.motion)
              )}
            </>
          ) : (
            <>
              <h2>Размер окна</h2>
              {range("width", "Ширина", 340, 620, "пкс")}
              {range("height", "Максимальная высота", 280, 640, "пкс")}
              <p>Короткий ответ занимает только нужное место. Длинный можно прокрутить.</p>
              <h2>Поле ввода</h2>
              {range("rows", "Количество строк", 1, 5, "")}
              <p>Выберите, сколько строк будет видно до прокрутки.</p>
            </>
          )}
        </section>
        <aside>
          <div className="bar">
            <strong>Предпросмотр</strong>
            {page === 2 && <small>{Math.round(scale * 100)}%</small>}
            {page !== 0 && (
              <button type="button" onClick={() => background(!light)}>
                {light ? "Тёмный фон" : "Светлый фон"}
              </button>
            )}
          </div>
          <div ref={stage} className={page === 0 ? "scene chat" : light ? "scene dawn" : "scene"}>
            {page === 0 ? (
              <>
                <ConstellationBackground enabled={p.stars} still={p.still} density={p.density} />
                <div className="bubble">Что у нас на сегодня?</div>
                <div className="bubble reply">
                  <strong>Luna</strong>
                  <br />В 11:00 встреча с командой. После обеда — проверка макетов.
                </div>
              </>
            ) : page === 1 ? (
              <button
                type="button"
                className="sphere"
                aria-label="Открыть быструю панель"
                onClick={() => tab(2)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  tab(2);
                  show("Меню");
                }}
              >
                <Sphere prefs={prefs} status={status} />
              </button>
            ) : (
              <div style={{ zoom: scale }}>
                <QuickPanel
                  preview
                  prefs={prefs}
                  status={view === "Ответ" ? "done" : status}
                  view={view === "Меню" ? "menu" : "input"}
                  text={view === "Ответ" ? "" : text}
                  onText={(v) => {
                    if (view === "Ответ") show("Ввод");
                    edit(v);
                  }}
                  files={file ? [new File(["Встреча в пятницу"], file)] : []}
                  answer={view === "Ответ" ? answer : ""}
                  micAvailable={false}
                  onAction={action}
                />
              </div>
            )}
          </div>
          {page === 2 &&
            options(["Ввод", "Ответ", "Меню"], view, (v) => {
              show(v);
              change("idle");
            })}
          {page === 1 &&
            options(
              ["Покой", "Работа", "Ожидание", "Готово"],
              { idle: "Покой", working: "Работа", waiting: "Ожидание", done: "Готово", paused: "" }[
                status
              ],
              (v) =>
                change(
                  v === "Покой"
                    ? "idle"
                    : v === "Работа"
                      ? "working"
                      : v === "Ожидание"
                        ? "waiting"
                        : "done",
                ),
            )}
        </aside>
      </div>
      <footer>
        <button
          type="button"
          onClick={() => {
            set(defaults);
            say("Настройки по умолчанию");
          }}
        >
          Сбросить всё
        </button>
        <small role="status">{note}</small>
        <button
          type="button"
          disabled={!dirty}
          onClick={() => {
            set(saved);
            say("");
          }}
        >
          Отменить
        </button>
        <button
          type="button"
          className="apply"
          disabled={!dirty}
          onClick={() => {
            save(p);
            say("Сохранено в демо до перезагрузки");
          }}
        >
          Применить
        </button>
      </footer>
    </main>
  );
}
createRoot(document.getElementById("root") as HTMLElement).render(<App />);
