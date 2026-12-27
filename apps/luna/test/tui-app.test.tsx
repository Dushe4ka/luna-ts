/**
 * Приложение TUI `LunaApp` (перенос `PY/tests/test_tui_app.py`, `test_tui_background.py`,
 * переключения тем из `test_tui_themes.py` и app-уровня `test_tui_chat.py`) против настоящего
 * сервера в процессе: `createApp` + `makeSessionBuild` с `FakeProvider`, `LunaClient` ходит в
 * `app.fetch` Hono без сети. Плюс сквозной ход, подтверждение `write_file` через модалку,
 * `/theme`, Ctrl+B и узкий терминал с ресайзом посреди хода (Review Focus 1).
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { LunaClient, ServerError } from "@luna/client";
import { FakeProvider, type ModelRequest, type Provider } from "@luna/core";
import { SessionStore } from "@luna/react";
import { MockTreeSitterClient } from "@opentui/core/testing";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { setProjectAccess } from "../src/config/config.ts";
import { type LunaApp as Server, shutdown } from "../src/server/app.ts";
import { EXIT_HINT, LunaApp, type LunaAppProps, SWITCH_REFUSAL } from "../src/tui/app.tsx";
import { createChatController, LOADING_REFUSAL } from "../src/tui/chat-controller.tsx";
import { readEffects } from "../src/tui/command-effects.ts";
import { TreeSitterContext } from "../src/tui/messages.tsx";
import { type PanelName, PanelRenderProbe } from "../src/tui/probe.ts";
import { GLYPH_SECONDS } from "../src/tui/pulse.tsx";
import { TOAST_MS, ToastStore } from "../src/tui/toasts.tsx";
import { CLEARED_EMPTY } from "../src/tui/transcript.tsx";
import { loadThemes } from "../src/ui/themes/index.ts";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  seed,
} from "./support/server.ts";

type Setup = Awaited<ReturnType<typeof testRender>>;

// кадры ждутся по-настоящему (сервер в процессе, таймеры): запас для Windows CI
setDefaultTimeout(30_000);

let tmp: string;
let env: Env;
let project: string;
let server: Server | null = null;
let setup: Setup | null = null;

beforeEach(() => {
  ({ tmp, env } = makeEnv("tui-app-"));
  tmp = realpathSync.native(tmp);
  project = join(tmp, "проект");
  mkdirSync(project);
});
afterEach(async () => {
  try {
    if (setup !== null) {
      const s = setup;
      act(() => s.renderer.destroy());
    }
    if (server !== null) await shutdown(server);
  } finally {
    setup = null;
    server = null;
    cleanup(tmp);
  }
});

const mockTreeSitter = new MockTreeSitterClient({ autoResolveTimeout: 0 });

/** Ворота: ход ждёт, пока тест их не откроет (или пока ход не отменят). */
function gated(inner: FakeProvider, gate: Promise<void>): Provider {
  return {
    name: "fake",
    async *stream(request: ModelRequest) {
      const aborted = new Promise<void>((resolve) =>
        request.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      await Promise.race([gate, aborted]);
      if (request.signal.aborted) return;
      yield* inner.stream(request);
    },
  };
}

interface Started {
  setup: Setup;
  server: Server;
  client: LunaClient;
  exits: number[];
}

/** Сервер в процессе, клиент поверх `app.fetch` и отрисованный `LunaApp`. */
async function start(
  opts: {
    server?: MakeAppOptions;
    props?: Partial<LunaAppProps>;
    sessionId?: string;
    width?: number;
    height?: number;
    beforeRender?: (server: Server) => void;
    /** Гонка с другим клиентом на /messages без запуска модели. */
    messageConflict?: () => string;
    /** Пробник рендеров панелей (A1). */
    probe?: (name: PanelName) => void;
  } = {},
): Promise<Started> {
  server = makeApp(env, opts.server ?? {});
  const app = server;
  opts.beforeRender?.(app);
  const client = new LunaClient({
    baseUrl: "http://luna.test",
    token: "t",
    fetch: async (input, init) => {
      if (opts.messageConflict && new URL(input).pathname.endsWith("/messages"))
        return Response.json({ error: opts.messageConflict() }, { status: 409 });
      return app.fetch(new Request(input, init));
    },
  });
  const exits: number[] = [];
  const props: LunaAppProps = {
    client,
    workdir: project,
    sessionId: opts.sessionId ?? "t1",
    provider: "fake",
    model: "m",
    themeChoice: "moonlight",
    darkTerminal: true,
    motion: false,
    env,
    onExit: (code) => exits.push(code),
    pollMs: 100,
    ...opts.props,
  };
  setup = await testRender(
    <PanelRenderProbe.Provider value={opts.probe ?? null}>
      <TreeSitterContext.Provider value={mockTreeSitter}>
        <LunaApp {...props} />
      </TreeSitterContext.Provider>
    </PanelRenderProbe.Provider>,
    { width: opts.width ?? 130, height: opts.height ?? 36, exitOnCtrlC: false },
  );
  await frameUntil(setup, (f) => f.includes("plan: off") || f.includes("plan: on"));
  return { setup, server: app, client, exits };
}

async function draw(s: Setup): Promise<void> {
  await act(async () => {
    await s.renderOnce();
  });
}

/** Ждать кадр, на котором `pred` истинно (по умолчанию до 5 с). */
async function frameUntil(
  s: Setup,
  pred: (frame: string) => boolean,
  ms = 10_000,
): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    await act(async () => {
      await Bun.sleep(20);
    });
    await draw(s);
    const frame = s.captureCharFrame();
    if (pred(frame)) return frame;
    if (Date.now() > deadline) {
      throw new Error(`кадр не дождался условия:\n${frame}`);
    }
  }
}

async function press(s: Setup, fn: () => void | Promise<void>): Promise<void> {
  await act(async () => {
    await fn();
  });
  await draw(s);
}

const type = (s: Setup, text: string) => press(s, () => s.mockInput.typeText(text));
const enter = (s: Setup) => press(s, () => s.mockInput.pressEnter());
const ctrl = (s: Setup, key: string) => press(s, () => s.mockInput.pressKey(key, { ctrl: true }));

/** Esc приходит через ~20 мс (таймер парсера stdin). */
async function esc(s: Setup): Promise<void> {
  await act(async () => {
    s.mockInput.pressEscape();
    await Bun.sleep(50);
  });
  await draw(s);
}

/** Цвет фона ячейки `(x, y)` как `#rrggbb`. */
function bgAt(s: Setup, x: number, y: number): string {
  let col = 0;
  for (const span of s.captureSpans().lines[y]?.spans ?? []) {
    const width = span.width;
    if (x < col + width) {
      const [r, g, b] = span.bg.toInts();
      return `#${[r, g, b].map((n) => (n ?? 0).toString(16).padStart(2, "0")).join("")}`;
    }
    col += width;
  }
  throw new Error(`нет ячейки ${x},${y}`);
}

/** Цвет текста ячейки `(x, y)` как `#rrggbb`. */
function fgAt(s: Setup, x: number, y: number): string {
  let col = 0;
  for (const span of s.captureSpans().lines[y]?.spans ?? []) {
    if (x < col + span.width) {
      const [r, g, b] = span.fg.toInts();
      return `#${[r, g, b].map((n) => (n ?? 0).toString(16).padStart(2, "0")).join("")}`;
    }
    col += span.width;
  }
  throw new Error(`нет ячейки ${x},${y}`);
}

const themeBg = (id: string): string =>
  (loadThemes(env).themes.find((t) => t.id === id)?.tokens.bg ?? "").toLowerCase();

describe("раскладка и запуск (PY test_tui_app.py)", () => {
  test("сайдбар, лента с баннером, поле, строка статуса и подсказка клавиш", async () => {
    const { setup: s } = await start();
    const frame = s.captureCharFrame();
    expect(frame).toContain("+ новая сессия");
    expect(frame).toContain("YOUR AI AGENT COMPANION");
    expect(frame).toContain("Панель");
    expect(frame).toContain("Новая сессия");
    // поле ввода в рамке над строкой статуса, строка статуса — внизу колонки чата
    const rows = frame.split("\n");
    const statusRow = rows.findIndex((r) => r.includes("plan: off"));
    expect(rows[statusRow - 1]).toContain("╰");
    expect(statusRow).toBe(rows.length - 3);
  });

  test("поле ввода в фокусе сразу после запуска", async () => {
    const { setup: s } = await start();
    await type(s, "hi");
    await frameUntil(s, (f) => f.includes("│  hi"));
  });

  test("история открытой сессии показывается при запуске", async () => {
    const { setup: s } = await start({
      beforeRender: (app) => {
        seed(app.state.log, project, "what does this repo do", "t1");
      },
    });
    await frameUntil(s, (f) => f.includes("what does this repo do"));
  });

  test("открытая сессия с full — предупреждение в ленте; с ask — ничего", async () => {
    const { setup: s } = await start({
      beforeRender: (app) => {
        seed(app.state.log, project, "старая беседа", "t1");
        setProjectAccess(project, "full", env);
      },
    });
    await frameUntil(s, (f) => f.includes("Полный доступ") && f.includes("вне проекта"));
  });

  test("открытая сессия с ask — без уведомления об уровне", async () => {
    const { setup: s } = await start({
      beforeRender: (app) => {
        seed(app.state.log, project, "старая беседа", "t1");
      },
    });
    const frame = await frameUntil(
      s,
      (f) => f.includes("старая беседа") && f.includes("plan: off · Запрашивать разрешение"),
    );
    expect(frame).not.toContain("/access");
  });

  test("отказ сервера показывается, TUI не падает", async () => {
    const { setup: s, exits } = await start({ server: { trustCheck: () => false } });
    // список сессий не получен — тост
    await frameUntil(s, (f) => f.includes("не отмечена как доверенная"));
    await type(s, "hello");
    await enter(s);
    await frameUntil(s, (f) => f.split("не отмечена").length > 2);
    await ctrl(s, "n");
    await frameUntil(s, (f) => f.includes("Папка не отмечена"));
    expect(exits).toEqual([]);
  });
});

describe("сквозной ход", () => {
  test("«привет» → Enter → ответ FakeProvider и стоимость в строке статуса", async () => {
    const { setup: s } = await start({ server: { default: [FakeProvider.text("ответ луны")] } });
    await type(s, "привет");
    await enter(s);
    const frame = await frameUntil(s, (f) => f.includes("ответ луны") && f.includes("0k in"));
    expect(frame).toContain("› привет");
    expect(frame).toContain("0k in · 0k out");
  });

  test("подтверждение write_file через модалку → файл записан", async () => {
    const { setup: s } = await start({
      server: {
        default: [
          FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }, "w1"),
          FakeProvider.text("записал"),
        ],
      },
    });
    await type(s, "запиши файл");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Разрешить всегда"));
    await enter(s);
    await frameUntil(s, (f) => f.includes("записал") && !f.includes("Разрешить всегда"));
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("x");
  });

  for (const motion of [false, true]) {
    test(`ui.motion=${motion}: таймер пульса ${motion ? "один" : "не заводится"} во время хода`, async () => {
      const pulseMs = GLYPH_SECONDS * 1000;
      const real = globalThis.setInterval;
      const delays: number[] = [];
      const spy = spyOn(globalThis, "setInterval").mockImplementation(((
        fn: () => void,
        ms?: number,
      ) => {
        delays.push(ms ?? 0);
        return real(fn, ms);
      }) as typeof setInterval);
      try {
        const gate = Promise.withResolvers<void>();
        const { setup: s } = await start({
          server: { wrap: (p) => gated(p, gate.promise) },
          props: { motion },
        });
        await type(s, "long job");
        await enter(s);
        const frame = await frameUntil(s, (f) => f.includes("Luna думает"));
        // без анимации глиф статичный; с анимацией — мерцающая звезда
        expect(frame.includes("⏺ Luna думает")).toBe(!motion);
        expect(delays.filter((ms) => ms === pulseMs)).toHaveLength(motion ? 1 : 0);
        // ход доходит до конца внутри теста (обновления — под `act`)
        gate.resolve();
        await frameUntil(s, (f) => !f.includes("Luna думает"));
      } finally {
        spy.mockRestore();
      }
    });
  }

  test("Esc отменяет идущий ход: «прервано»", async () => {
    const gate = Promise.withResolvers<void>();
    const { setup: s, client } = await start({
      server: { wrap: (p) => gated(p, gate.promise) },
    });
    const cancel = spyOn(client, "cancel");
    await type(s, "long job");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Luna думает"));
    await esc(s);
    await frameUntil(s, (f) => f.includes("прервано") && !f.includes("Luna думает"));
    // глобальный Esc приложения не отменяет второй раз (поле уже отменило)
    expect(cancel).toHaveBeenCalledTimes(1);
    gate.resolve();
  });

  test("Ctrl+C: без хода — подсказка; во время хода — отмена; дважды — выход 130", async () => {
    const gate = Promise.withResolvers<void>();
    // поддельные часы: окно второго Ctrl+C не зависит от скорости кадров (Windows CI)
    const clock = { ms: 0 };
    const { setup: s, exits } = await start({
      server: { wrap: (p) => gated(p, gate.promise) },
      props: { now: () => clock.ms },
    });
    await ctrl(s, "c");
    await frameUntil(s, (f) => f.includes(EXIT_HINT));
    expect(exits).toEqual([]);
    clock.ms += 1_001; // окно закрылось
    await type(s, "long job");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Luna думает"));
    await ctrl(s, "c");
    await frameUntil(s, (f) => f.includes("прервано"));
    expect(exits).toEqual([]);
    clock.ms += 999; // ещё в окне
    await ctrl(s, "c");
    expect(exits).toEqual([EXIT_INTERRUPTED_CODE]);
    gate.resolve();
  });

  test("смена сессии во время хода — отказ тостом", async () => {
    const gate = Promise.withResolvers<void>();
    const { setup: s } = await start({ server: { wrap: (p) => gated(p, gate.promise) } });
    await type(s, "long job");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Luna думает"));
    await ctrl(s, "n");
    await frameUntil(s, (f) => f.includes(SWITCH_REFUSAL.slice(0, 30)));
    gate.resolve();
    await frameUntil(s, (f) => !f.includes("Luna думает"));
  });
});

const EXIT_INTERRUPTED_CODE = 130;

describe("клавиши и фокус", () => {
  test("Ctrl+B прячет и возвращает сайдбар", async () => {
    const { setup: s } = await start();
    expect(s.captureCharFrame()).toContain("+ новая сессия");
    await ctrl(s, "b");
    await frameUntil(s, (f) => !f.includes("+ новая сессия"));
    await ctrl(s, "b");
    await frameUntil(s, (f) => f.includes("+ новая сессия"));
  });

  test("Tab переводит фокус в сайдбар и обратно; Enter в сайдбаре — новая сессия", async () => {
    const { setup: s, server: app } = await start();
    await press(s, () => s.mockInput.pressTab());
    await type(s, "zz");
    expect(s.captureCharFrame()).not.toContain("│  zz");
    await press(s, () => s.mockInput.pressTab());
    await type(s, "ok");
    await frameUntil(s, (f) => f.includes("│  ok"));
    expect(app).toBeDefined();
  });

  test("Tab при открытом списке команд подставляет команду, фокус остаётся в поле", async () => {
    const { setup: s } = await start();
    await type(s, "/hel");
    await frameUntil(s, (f) => f.includes("/help  show this help"));
    await press(s, () => s.mockInput.pressTab());
    await type(s, "x");
    await frameUntil(s, (f) => f.includes("│  /help x"));
  });

  test("Esc при фокусе в сайдбаре отменяет ход", async () => {
    const gate = Promise.withResolvers<void>();
    const { setup: s, client } = await start({ server: { wrap: (p) => gated(p, gate.promise) } });
    const cancel = spyOn(client, "cancel");
    await type(s, "long job");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Luna думает"));
    await press(s, () => s.mockInput.pressTab());
    await esc(s);
    await frameUntil(s, (f) => f.includes("прервано"));
    expect(cancel).toHaveBeenCalledTimes(1);
    gate.resolve();
  });

  test("Ctrl+G отправляет текст поля в фон; пустое поле — подсказка", async () => {
    const gate = Promise.withResolvers<void>();
    const { setup: s } = await start({
      server: { default: [FakeProvider.text("готово")], wrap: (p) => gated(p, gate.promise) },
    });
    await ctrl(s, "g");
    await frameUntil(s, (f) => f.includes("Введите задачу, затем Ctrl+G."));
    await type(s, "index the repo");
    await ctrl(s, "g");
    await frameUntil(s, (f) => f.includes("отправлено в фон") && f.includes("› index the repo"));
    expect(s.captureCharFrame()).not.toContain("│  index the repo");
    // опрос успевает увидеть запуск живым, потом он заканчивается
    await act(async () => {
      await Bun.sleep(400);
    });
    gate.resolve();
    // опрос /agents: конец фонового запуска — тост, история открытой сессии перечитана
    await frameUntil(s, (f) => f.includes("Фоновая сессия «") && f.includes("завершена"));
    await frameUntil(s, (f) => f.includes("готово"));
  });
});

describe("slash-команды", () => {
  test("/help — справка в ленте без хода к агенту", async () => {
    const { setup: s } = await start();
    await type(s, "/help");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Задачи агенту") && f.includes("Изменения"));
  });

  test("/clear очищает ленту; /exit и /quit выходят", async () => {
    const { setup: s, exits } = await start();
    await type(s, "/help");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Задачи агенту"));
    await type(s, "/clear");
    await enter(s);
    // пустая лента — тусклая подсказка (решение B2), баннер не возвращается
    const cleared = await frameUntil(
      s,
      (f) =>
        !f.includes("Задачи агенту") && !f.includes("YOUR AI AGENT") && f.includes(CLEARED_EMPTY),
    );
    const row = cleared.split("\n").findIndex((r) => r.includes(CLEARED_EMPTY));
    const col = [...(cleared.split("\n")[row] ?? "")].join("").indexOf("Лента");
    const theme = loadThemes(env).themes.find((t) => t.id === "moonlight");
    expect(fgAt(s, col, row)).toBe((theme?.tokens.muted ?? "").toLowerCase());
    await type(s, "/quit");
    await enter(s);
    await frameUntil(s, () => exits.length > 0);
    expect(exits).toEqual([0]);
  });

  test("/theme → модалка → «Дневная луна»: цвета сменились, ui.theme записан", async () => {
    const { setup: s } = await start();
    expect(bgAt(s, 60, 2)).toBe(themeBg("moonlight"));
    await type(s, "/theme");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Тема оформления"));
    // выделена текущая (Полная луна); вниз — «Дневная луна»: живой просмотр
    await press(s, () => s.mockInput.pressArrow("down"));
    await enter(s);
    await frameUntil(s, (f) => f.includes("тема → Дневная луна") && !f.includes("Тема оформления"));
    expect(bgAt(s, 60, 2)).toBe(themeBg("daymoon"));
    const config = readFileSync(join(env.XDG_CONFIG_HOME ?? "", "luna", "config.toml"), "utf8");
    expect(config).toContain('theme = "daymoon"');
  });

  test("Esc в выборе темы возвращает прежнюю тему, ничего не пишет", async () => {
    const { setup: s } = await start();
    await type(s, "/theme");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Тема оформления"));
    await press(s, () => s.mockInput.pressArrow("down"));
    await frameUntil(s, () => bgAt(s, 60, 2) === themeBg("daymoon"));
    await esc(s);
    await frameUntil(s, (f) => !f.includes("Тема оформления"));
    expect(bgAt(s, 60, 2)).toBe(themeBg("moonlight"));
    expect(existsSync(join(env.XDG_CONFIG_HOME ?? "", "luna", "config.toml"))).toBe(false);
  });

  test("/fork переключает на новую сессию", async () => {
    const { setup: s, server: app } = await start({
      beforeRender: (a) => {
        seed(a.state.log, project, "исходная беседа", "t1");
      },
    });
    await frameUntil(s, (f) => f.includes("исходная беседа"));
    await type(s, "/fork");
    await enter(s);
    // новая сессия — ветка с той же историей: она в сайдбаре первой и стала текущей (полоса)
    const frame = await frameUntil(
      s,
      (f) => f.split("\n").filter((r) => /исходная беседа +сейчас/.test(r)).length === 2,
    );
    const rows = frame.split("\n").filter((r) => /исходная беседа +сейчас/.test(r));
    expect(rows[0]?.startsWith("▌")).toBe(true);
    expect(rows[1]?.startsWith("▌")).toBe(false);
    expect(app.state.log.children("t1")).toHaveLength(1);
  });
});

describe("узкий терминал и ресайз (Review Focus 1)", () => {
  test("60×20 посреди хода: рамка поля целая, строка статуса видна", async () => {
    const gate = Promise.withResolvers<void>();
    const { setup: s } = await start({
      server: { wrap: (p) => gated(p, gate.promise), default: [FakeProvider.text("ок")] },
    });
    await type(s, "long job");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Luna думает"));
    await act(async () => {
      s.resize(60, 20);
    });
    const frame = await frameUntil(s, (f) => f.split("\n")[0]?.length === 60);
    const rows = frame.split("\n");
    const top = rows.findIndex((r) => r.includes("╭"));
    const bottom = rows.findIndex((r) => r.includes("╰"));
    expect(top).toBeGreaterThan(0);
    expect(bottom).toBeGreaterThan(top);
    expect(rows[top]).toContain("╮");
    expect(rows[bottom]).toContain("╯");
    // строка статуса сразу под полем (длинная обрезается справа), подсказка клавиш — последней
    expect(rows[bottom + 1]).toContain("anthropic");
    expect(rows[bottom + 2]).toContain("Панель");
    expect(frame).toContain("Luna думает");
    gate.resolve();
    await frameUntil(s, (f) => f.includes("ок"));
  });
});

describe("автоскрытие сайдбара (решение пользователя B4)", () => {
  test("79 колонок — сайдбар скрыт, чату не меньше 50; Ctrl+B показывает его вручную", async () => {
    const { setup: s } = await start({ width: 79, height: 30 });
    const frame = s.captureCharFrame();
    expect(frame).not.toContain("+ новая сессия");
    // рамка поля ввода — во всю ширину чата: от первой колонки
    const top = frame.split("\n").find((r) => r.includes("╭")) ?? "";
    expect(top.indexOf("╭")).toBe(0);
    await ctrl(s, "b");
    await frameUntil(s, (f) => f.includes("+ новая сессия"));
    await ctrl(s, "b");
    await frameUntil(s, (f) => !f.includes("+ новая сессия"));
  });

  test("80 колонок — сайдбар виден, чату 50 колонок; ресайз до 79 прячет его", async () => {
    // старт пошире: на 80 колонках строка статуса обрезается до «plan: off», которого ждёт `start`
    const { setup: s } = await start({ width: 100, height: 30 });
    await act(async () => {
      s.resize(80, 30);
    });
    const frame = await frameUntil(s, (f) => f.split("\n")[0]?.length === 80);
    expect(frame).toContain("+ новая сессия");
    const top = frame.split("\n").find((r) => r.includes("╭")) ?? "";
    expect([...top].length - [...top].indexOf("╭")).toBe(50);
    await act(async () => {
      s.resize(79, 30);
    });
    await frameUntil(s, (f) => !f.includes("+ новая сессия"));
    await act(async () => {
      s.resize(80, 30);
    });
    await frameUntil(s, (f) => f.includes("+ новая сессия"));
  });
});

describe("смена сессии (PY test_switching_sessions_reloads_that_threads_history)", () => {
  test("выбор в сайдбаре показывает историю выбранной сессии, а не прежней", async () => {
    const { setup: s } = await start({
      beforeRender: (app) => {
        seed(app.state.log, project, "session one", "t1");
        seed(app.state.log, project, "session two", "t2");
      },
    });
    await frameUntil(s, (f) => f.includes("› session one") && f.includes("session two"));
    await press(s, () => s.mockInput.pressTab());
    // курсор на «+ новая сессия»; ниже — сессии, новые первыми
    const rows = s.captureCharFrame().split("\n");
    const firstSession = rows.findIndex((r) => /session (one|two) +сейчас/.test(r));
    const target = rows[firstSession]?.includes("session two") ? 1 : 2;
    for (let i = 0; i < target; i++) await press(s, () => s.mockInput.pressArrow("down"));
    await enter(s);
    const frame = await frameUntil(s, (f) => f.includes("› session two"));
    expect(frame).not.toContain("› session one");
    // фокус вернулся в поле
    await type(s, "ok");
    await frameUntil(s, (f) => f.includes("│  ok"));
  });
});

describe("команды во время хода и ключ провайдера", () => {
  test("команда просмотра во время хода отвечает тостом, лента не трогается", async () => {
    const gate = Promise.withResolvers<void>();
    const { setup: s } = await start({ server: { wrap: (p) => gated(p, gate.promise) } });
    await type(s, "long job");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Luna думает"));
    await type(s, "/context");
    await enter(s);
    const frame = await frameUntil(s, (f) => f.includes("(no pinned files)"));
    expect(frame).not.toContain("› /context");
    // команда изменения во время хода — отказ тостом
    await type(s, "/plan");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Дождитесь окончания ответа."));
    gate.resolve();
    await frameUntil(s, (f) => !f.includes("Luna думает"));
  });

  test("/provider без ключа → модалка ключа → ключ сохранён, провайдер переключён", async () => {
    const { setup: s } = await start();
    await type(s, "/provider openai");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Enter сохранить · Esc отмена"));
    await type(s, "sk-test-123");
    expect(s.captureCharFrame()).not.toContain("sk-test-123");
    await enter(s);
    const frame = await frameUntil(s, (f) => f.includes("Ключ сохранён, провайдер → openai"));
    expect(frame).not.toContain("sk-test-123");
    // подсказка в ленте под модалкой видна, когда модалка закрылась (подложка сплошная, B1)
    expect(frame).toContain("нужен ключ для openai — введите его в окне");
    await frameUntil(s, (f) => f.includes("provider → openai") && f.includes("openai (модель"));
  });

  test("Esc в модалке ключа — «ввод ключа отменён»", async () => {
    const { setup: s } = await start();
    await type(s, "/provider openai");
    await enter(s);
    await frameUntil(s, (f) => f.includes("Enter сохранить · Esc отмена"));
    await esc(s);
    await frameUntil(s, (f) => f.includes("ввод ключа отменён"));
  });
});

describe("контроллер чата", () => {
  test("отправка во время перечитывания истории отказывается и возвращает текст в поле", async () => {
    const gate = Promise.withResolvers<void>();
    const store = new SessionStore({
      client: {
        async *send() {},
        async decide() {},
        async cancel() {
          return true;
        },
        async history() {
          await gate.promise;
          return [];
        },
        async *attach() {},
        async runCommand() {
          throw new Error("not used");
        },
      },
      sessionId: "s1",
      workdir: "/w",
    });
    const toasts: string[] = [];
    const typed: string[] = [];
    const controller = createChatController({
      client: {
        state: async () => ({ provider: "p", model: "m", plan: false, pinned: [] }),
      } as unknown as LunaClient,
      workdir: "/w",
      env,
      darkTerminal: true,
      themeChoice: "moonlight",
      live: () => ({
        store,
        sessionId: "s1",
        busy: false,
        commands: [],
        sessionsView: { groups: [], anyRunning: false, error: null, loading: false, loaded: true },
      }),
      input: () => ({ text: () => "", setText: (t) => typed.push(t) }),
      toast: (text) => toasts.push(text),
      setLines: () => {},
      setModals: () => {},
      setStatus: () => {},
      onTheme: () => {},
      openSession: () => {},
      newSession: async () => {},
      refreshSessions: async () => {},
      hideBanner: () => {},
      exit: () => {},
    });
    const reload = controller.reloadHistory(store, true);
    controller.submit("привет");
    expect(toasts).toEqual([LOADING_REFUSAL]);
    expect(typed).toEqual(["привет"]);
    gate.resolve();
    await reload;
    store.dispose();
  });

  test("readEffects: известные эффекты разобраны, неизвестные пропущены", () => {
    expect(
      readEffects({
        theme: "daymoon",
        session: "s2",
        reload_after_turn: true,
        need_key: { provider: "openai", env_var: null, hint: "h" },
        brand_new: 1,
      }),
    ).toEqual({
      theme: "daymoon",
      pickTheme: false,
      needKey: { provider: "openai", hint: "h" },
      session: "s2",
      reloadAfterTurn: true,
      provider: null,
      any: true,
    });
    expect(readEffects({}).any).toBe(false);
    expect(readEffects({ pick_theme: { current: "auto" } }).pickTheme).toBe(true);
  });
});

describe("тосты", () => {
  test("не больше трёх сразу, исчезают по сроку, порядок — старые первыми", () => {
    const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
    const store = new ToastStore({
      timer: (fn, ms) => {
        const t = { fn, ms, live: true };
        timers.push(t);
        return () => {
          t.live = false;
        };
      },
    });
    for (const text of ["a", "b", "c", "d"]) store.push(text);
    expect(store.getSnapshot().map((t) => t.text)).toEqual(["b", "c", "d"]);
    expect(timers[0]?.live).toBe(false); // вытесненный — без таймера
    expect(timers[1]?.ms).toBe(TOAST_MS);
    timers[1]?.fn();
    expect(store.getSnapshot().map((t) => t.text)).toEqual(["c", "d"]);
    store.push("e", { level: "error", title: "/usage", timeoutMs: 10_000 });
    expect(store.getSnapshot().at(-1)).toMatchObject({ level: "error", title: "/usage" });
    expect(timers.at(-1)?.ms).toBe(10_000);
    store.dispose();
    expect(timers.every((t) => !t.live || t === timers[1])).toBe(true);
  });

  test("тост справа сверху, с полосой уровня", async () => {
    const { setup: s } = await start({ props: { themeWarnings: ["тема x: битая — пропущена"] } });
    const frame = await frameUntil(s, (f) => f.includes("тема x: битая"));
    const row = frame.split("\n").findIndex((r) => r.includes("тема x: битая"));
    const line = frame.split("\n")[row] ?? "";
    expect(row).toBeLessThan(6);
    expect(line.indexOf("тема x")).toBeGreaterThan(130 / 2);
    expect(line).toContain("▌");
  });
});

describe("правки ревью задачи 5", () => {
  test("опрос: тик во время идущего опроса второй запрос не начинает", async () => {
    const { setup: s, client } = await start({ props: { pollMs: 60_000 } });
    const gate = Promise.withResolvers<Record<string, unknown>>();
    const agents = spyOn(client, "agents").mockImplementation(() => gate.promise);
    const { AgentsPoller } = await import("../src/tui/agents-poll.ts");
    const poller = new AgentsPoller({
      agents: () => client.agents(),
      openSessionId: () => "t1",
      isBusy: () => false,
      sessionsRunning: () => true,
      toast: () => {},
      refreshSessions: async () => {},
      reloadHistory: async () => {},
      watch: () => {},
    });
    const first = poller.tick();
    await poller.tick();
    expect(agents).toHaveBeenCalledTimes(1);
    gate.resolve({ runs: [], tasks: [] });
    await first;
    await poller.tick();
    expect(agents).toHaveBeenCalledTimes(2);
    expect(s).toBeDefined();
  });

  test("таймер опроса снимается при размонтировании", async () => {
    const created: unknown[] = [];
    const cleared: unknown[] = [];
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      const id = realSet(fn, ms);
      if (ms === 4_321) created.push(id);
      return id;
    }) as typeof setInterval);
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(((id: unknown) => {
      cleared.push(id);
      realClear(id as ReturnType<typeof setInterval>);
    }) as typeof clearInterval);
    try {
      const { setup: s } = await start({ props: { pollMs: 4_321 } });
      expect(created).toHaveLength(1);
      act(() => s.renderer.destroy());
      setup = null;
      expect(cleared).toContain(created[0]);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  test("смена сессии освобождает прежнее хранилище", async () => {
    const disposed: string[] = [];
    const original = SessionStore.prototype.dispose;
    SessionStore.prototype.dispose = function (this: SessionStore) {
      disposed.push(this.sessionId);
      original.call(this);
    };
    try {
      const { setup: s } = await start({
        beforeRender: (app) => {
          seed(app.state.log, project, "session one", "t1");
          seed(app.state.log, project, "session two", "t2");
        },
      });
      await frameUntil(s, (f) => f.includes("› session one"));
      await type(s, "/resume t2");
      await enter(s);
      await frameUntil(s, (f) => f.includes("› session two") && !f.includes("› session one"));
      expect(disposed).toContain("t1");
      expect(disposed).not.toContain("t2");
    } finally {
      SessionStore.prototype.dispose = original;
    }
  });

  test("/sessions — выбор сессии модалкой", async () => {
    const { setup: s } = await start({
      beforeRender: (app) => {
        seed(app.state.log, project, "session one", "t1");
        seed(app.state.log, project, "session two", "t2");
      },
    });
    await frameUntil(s, (f) => f.includes("› session one") && f.includes("session two"));
    await type(s, "/sessions");
    await enter(s);
    // подложка модалки сплошная (решение B1): видна только сама модалка
    await frameUntil(s, (f) => f.includes("Сессии") && f.includes("Сегодня"));
    // выделена текущая (t1); выбираем соседнюю строку с «session two»
    const frame = s.captureCharFrame();
    const rows = frame.split("\n");
    const one = rows.findIndex((r) => r.includes("▌") && /session one {2}/.test(r));
    const two = rows.findIndex((r) => r.includes("▌") && /session two {2}/.test(r));
    const arrow = two < one ? "up" : "down";
    await press(s, () => s.mockInput.pressArrow(arrow));
    await enter(s);
    await frameUntil(s, (f) => f.includes("› session two") && !f.includes("Сессии "));
  });

  test("/queue · 60×20 · чужой ход виден с пустым вводом до завершения", async () => {
    const gate = Promise.withResolvers<void>();
    const {
      setup: s,
      client,
      server,
    } = await start({
      width: 60,
      height: 20,
      server: {
        wrap: (p) => gated(p, gate.promise),
        default: [FakeProvider.text("ответ из окна")],
      },
    });
    try {
      expect(s.captureCharFrame()).not.toContain("Luna работает");
      await act(async () => {
        await client.background("t1", "долгий запрос", project);
      });
      const running = await frameUntil(s, (f) => f.includes("Luna работает"), 2000);
      expect(running).not.toContain("/queue");
      expect(running).not.toContain("Luna думает");
      await act(async () => {
        await client.queueAction("t1", { action: "pause" });
      });
      await frameUntil(s, (f) => f.includes("/queue · Пауза · Luna работает"));
      await act(async () => {
        await client.queueAction("t1", { action: "resume" });
      });
      await frameUntil(s, (f) => !f.includes("/queue") && f.includes("Luna работает"));
      await ctrl(s, "b");
      const sidebar = await frameUntil(s, (f) => f.includes("◌ ") || f.includes("● "), 2000);
      expect(sidebar).not.toContain("Luna работает");
      await ctrl(s, "b");
      await frameUntil(s, (f) => f.includes("Luna работает"));
      await type(s, "я");
      const draft = await frameUntil(s, (f) => f.includes("Ctrl+Enter"));
      expect(draft).not.toContain("Luna работает");
      await press(s, () => s.mockInput.pressBackspace());
      await frameUntil(s, (f) => f.includes("Luna работает"));
    } finally {
      await act(async () => {
        gate.resolve();
        await server.state.manager.wait("t1");
      });
    }
    const done = await frameUntil(s, (f) => f.includes("ответ из окна"));
    expect(done).not.toContain("Luna работает");
    expect(done).not.toContain("Ctrl+Enter");
  });

  test("/queue · при ответе нет нулевого счётчика, общий режим приходит из другого окна", async () => {
    const gate = Promise.withResolvers<void>();
    const {
      setup: s,
      client,
      server,
    } = await start({
      width: 60,
      server: { wrap: (p) => gated(p, gate.promise) },
    });
    try {
      expect(s.captureCharFrame()).not.toContain("/queue");
      await type(s, "первый");
      await enter(s);
      const busy = await frameUntil(s, (f) => f.includes("Luna думает"));
      expect(busy).not.toContain("Luna работает");
      expect(busy).not.toContain("/queue");
      expect(busy).not.toContain("Ctrl+Enter");
      expect(busy).not.toContain("Очередь пуста");
      await act(async () => {
        await client.queueAction("t1", { action: "pause" });
      });
      const paused = await frameUntil(s, (f) => f.includes("/queue · Пауза"));
      expect(paused).not.toContain("/queue · 0");
      await act(async () => {
        await client.queueAction("t1", { action: "resume" });
      });
      await frameUntil(s, (f) => !f.includes("/queue"));
      await type(s, "черновик");
      const draft = await frameUntil(s, (f) => f.includes("Ctrl+Enter"));
      expect(draft).not.toContain("/queue · 0");
      await act(async () => {
        await client.queueAction("_", { action: "mode", mode: "interrupt" });
      });
      const interrupt = await frameUntil(s, (f) => f.includes("Новое сообщение прервёт ответ"));
      expect(interrupt).not.toContain("Ctrl+Enter");
      await act(async () => {
        await client.queueAction("_", { action: "mode", mode: "queue" });
      });
      await frameUntil(s, (f) => f.includes("Ctrl+Enter") && !f.includes("прервёт ответ"));
    } finally {
      await act(async () => {
        gate.resolve();
        await server.state.manager.wait("t1");
      });
    }
    await frameUntil(s, (f) => !f.includes("Luna думает") && !f.includes("Ctrl+Enter"));
  });

  for (const mode of ["queue", "interrupt"] as const) {
    test(`/queue · ${mode} · срочная замена прерывает один ход и показывает быстрый ответ`, async () => {
      const gate = Promise.withResolvers<void>();
      const inputs: ModelRequest[] = [];
      const { setup: s, client } = await start({
        server: {
          default: [FakeProvider.text("результат замены")],
          wrap: (p) => ({
            name: p.name,
            async *stream(request) {
              inputs.push(request);
              if (inputs.length === 1) yield* gated(p, gate.promise).stream(request);
              else yield* p.stream(request);
            },
          }),
        },
      });
      try {
        await act(async () => {
          await client.queueAction("_", { action: "mode", mode });
        });
        const action = spyOn(client, "queueAction");
        const send = spyOn(client, "send");
        await type(s, "исходный запрос");
        await enter(s);
        await frameUntil(s, (f) => f.includes("Luna думает") && inputs.length === 1);
        const content = "  другой вопрос  ";
        await type(s, content);
        if (mode === "queue") await press(s, () => s.mockInput.pressKey("\x1b[13;5u"));
        else await enter(s);
        const frame = await frameUntil(s, (f) => f.includes("результат замены"), 3000);
        expect(frame.split("результат замены")).toHaveLength(2);
        expect(frame.split("другой вопрос")).toHaveLength(2);
        expect(inputs).toHaveLength(2);
        expect(inputs[0]?.signal.aborted).toBe(true);
        expect(send).toHaveBeenCalledTimes(1);
        expect(action).toHaveBeenCalledTimes(1);
        expect(action.mock.calls[0]?.[1]).toMatchObject({
          action: "send",
          source: "tui",
          ...(mode === "queue" && { now: true }),
          body: { content },
        });
        expect((await client.messageQueue("t1")).items).toEqual([]);
      } finally {
        gate.resolve();
      }
    });
  }

  for (const key of ["Esc", "Ctrl+C"]) {
    test(`/queue · ${key} останавливает по ID чужой ход и сохраняет остаток на паузе`, async () => {
      const gate = Promise.withResolvers<void>();
      const {
        setup: s,
        client,
        server,
      } = await start({
        beforeRender: (app) => {
          seed(app.state.log, project, "тест", "t1");
        },
        server: { wrap: (p) => gated(p, gate.promise) },
      });
      const cancel = spyOn(client, "cancel");
      try {
        await act(async () => {
          await client.queueAction("t1", { action: "pause" });
          for (const content of ["запрос", "следующий"])
            await client.queueAction("t1", {
              action: "send",
              requestId: content,
              source: "desktop",
              body: { workdir: project, content },
            });
          await client.queueAction("t1", { action: "resume" });
        });
        await frameUntil(s, (f) => f.includes("/queue · 1") && !!server.state.manager.get("t1"));
        const id = server.state.manager.get("t1")?.runId;
        expect(id).toBeDefined();
        if (key === "Esc") await esc(s);
        else await ctrl(s, "c");
        expect(cancel.mock.calls).toEqual([["t1", id]]);
        await frameUntil(s, (f) => f.includes("/queue · 1 · Пауза"));
        const queue = await client.messageQueue("t1");
        expect(queue.paused).toBe(true);
        expect(queue.items.map((i) => i.content)).toEqual(["следующий"]);
      } finally {
        gate.resolve();
      }
    });
  }

  for (const [width, height] of [
    [36, 12],
    [60, 20],
  ] as const) {
    test(`/access · ${width}×${height} · внешний полный доступ виден до отзыва`, async () => {
      const { setup: s, client } = await start({
        width,
        height,
        beforeRender: (app) => {
          seed(app.state.log, project, "тест", "t1");
        },
      });
      await act(async () => {
        await client.runCommand("t1", "/access full --confirmed", project);
      });
      await frameUntil(s, (f) => f.includes("plan: off · Полный доступ"), 2000);
      await act(async () => {
        await client.runCommand("t1", "/access ask", project);
      });
      await frameUntil(s, (f) => !f.includes("Полный доступ"));
    });
  }

  test("/access · внешний выбор в открытом чате обновляет статус без нового хода", async () => {
    const { setup: s, client } = await start({
      beforeRender: (app) => {
        seed(app.state.log, project, "тест", "t1");
      },
    });
    for (const [level, label] of [
      ["auto", "Подтверждать за меня"],
      ["ask", "Запрашивать разрешение"],
    ] as const) {
      await act(async () => {
        await client.runCommand("t1", `/access ${level}`, project);
      });
      await frameUntil(s, (f) => f.includes(`plan: off · ${label}`), 2000);
    }
  });

  test("web_search · общий агент TUI получает инструмент и возвращает данные локальной выдачи", async () => {
    const providers = new Map<string, FakeProvider>();
    const html = readFileSync(join(import.meta.dir, "fixtures", "ddg.html"), "utf8");
    const { setup: s } = await start({
      server: {
        providers,
        default: [
          FakeProvider.call("web_search", { query: "bun runtime" }),
          FakeProvider.text("нашла документацию"),
        ],
      },
    });
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response(html));
    try {
      await type(s, "найди документацию Bun");
      await enter(s);
      await frameUntil(s, (f) => f.includes("нашла документацию"), 3000);
      const requests = providers.get("t1")?.requests;
      expect(requests?.[0]?.tools.map((t) => t.name)).toContain("web_search");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(requests?.[1]?.messages)).toContain("Bun — Docs");
    } finally {
      fetch.mockRestore();
    }
  });

  test("web_search · в закрытом контуре общий агент TUI не получает веб-поиск", async () => {
    env.LUNA_PLUGIN_MODE = "local";
    const providers = new Map<string, FakeProvider>();
    const { setup: s } = await start({
      server: { providers, default: [FakeProvider.text("локальный ответ")] },
    });
    await type(s, "проверь доступные инструменты");
    await enter(s);
    await frameUntil(s, (f) => f.includes("локальный ответ"));
    const request = providers.get("t1")?.requests[0];
    if (!request) throw Error("Нет запроса агенту");
    expect(request.tools.map((t) => t.name)).not.toContain("web_search");
  });

  test("/queue · быстрый ответ из другого окна приходит до закрытия локального потока", async () => {
    const gate = Promise.withResolvers<void>();
    const {
      setup: s,
      client,
      server,
    } = await start({
      server: { default: [FakeProvider.text("первый итог"), FakeProvider.text("второй итог")] },
    });
    const send = client.send.bind(client);
    spyOn(client, "send").mockImplementation(async function* (...args) {
      yield* send(...args);
      await gate.promise;
    });
    try {
      await type(s, "первое");
      await enter(s);
      await frameUntil(s, (f) => f.includes("первый итог"));
      const first = server.state.manager.get("t1");
      await act(async () => {
        await client.queueAction("t1", {
          action: "send",
          requestId: "other",
          source: "orb",
          body: { workdir: project, content: "второе" },
        });
      });
      await frameUntil(s, () => {
        const next = server.state.manager.get("t1");
        return next !== first && next?.status === "done";
      });
      // Изменение очереди подтверждает, что SSE уже прошёл оба завершения.
      await act(async () => {
        await client.queueAction("t1", { action: "pause" });
      });
      await frameUntil(s, (f) => f.includes("/queue · Пауза"));
    } finally {
      gate.resolve();
    }
    const frame = await frameUntil(s, (f) => f.includes("второй итог"), 2000);
    expect(frame.split("первый итог")).toHaveLength(2);
    expect(frame.split("второй итог")).toHaveLength(2);
  });

  test("/queue · быстрый второй Enter во время хода ставит текст в очередь один раз", async () => {
    const gate = Promise.withResolvers<void>();
    const { setup: s, client } = await start({ server: { wrap: (p) => gated(p, gate.promise) } });
    const send = spyOn(client, "send");
    const action = spyOn(client, "queueAction");
    try {
      await type(s, "первый");
      await enter(s);
      await type(s, "второй");
      await enter(s);
      await frameUntil(s, (f) => f.includes("/queue · 1"));
      expect(send).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledTimes(1);
      expect(action.mock.calls[0]?.[1]).toMatchObject({
        action: "send",
        source: "tui",
        body: { workdir: project, content: "второй" },
      });
      await type(s, "/queue");
      await enter(s);
      await frameUntil(s, (f) => f.includes("Очередь · 1") && f.includes("второй"));
      await press(s, () => s.mockInput.pressTab());
      await enter(s);
      await frameUntil(s, (f) => f.includes("Возобновить"));
      expect((await client.messageQueue("t1")).paused).toBe(true);
      await press(s, () => s.mockInput.pressTab());
      await enter(s);
      await frameUntil(s, (f) => f.includes("Очередь возобновлена"));
      expect((await client.messageQueue("t1")).paused).toBe(false);
      await esc(s);
    } finally {
      gate.resolve();
    }
    await frameUntil(s, (f) => !f.includes("Luna думает"));
  });

  test("/queue · 409 session_busy переносит сообщение, конфликт профиля не повторяет отправку", async () => {
    let code = "profile_conflict";
    const { setup: s, client } = await start({
      beforeRender: (app) => {
        seed(app.state.log, project, "тест", "t1");
      },
      messageConflict: () => code,
    });
    const send = spyOn(client, "send");
    const state = spyOn(client, "state");
    const queue = spyOn(client, "queueAction").mockResolvedValue({
      sessionId: "t1",
      mode: "queue",
      paused: false,
      items: [],
    });
    await type(s, code);
    await enter(s);
    // После отклонённого хода контроллер перечитывает состояние, независимо от текста ошибки.
    await frameUntil(s, () => send.mock.calls.length === 1 && state.mock.calls.length > 0);
    expect(queue).not.toHaveBeenCalled();
    code = "session_busy";
    await type(s, code);
    await enter(s);
    await frameUntil(s, () => queue.mock.calls.length > 0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0]?.[1]).toMatchObject({
      action: "send",
      source: "tui",
      body: { content: "session_busy", workdir: project, expected_profile: null },
    });
  });

  test("/queue · Ctrl+Enter передаёт исходный текст и now, отказ возвращает черновик", async () => {
    const { setup: s, client } = await start({
      beforeRender: (app) => {
        seed(app.state.log, project, "тест", "t1");
      },
    });
    await act(async () => {
      await client.queueAction("t1", { action: "pause" });
    });
    await frameUntil(s, (f) => f.includes("/queue · Пауза"));
    const queue = spyOn(client, "queueAction").mockRejectedValueOnce(
      new ServerError("HTTP 409: queue_changed", { status: 409, code: "queue_changed" }),
    );
    const send = spyOn(client, "send");
    const content = "  уточни  @image.png  ";
    await type(s, content);
    await press(s, () => s.mockInput.pressKey("\x1b[13;5u"));
    await frameUntil(
      s,
      (f) => f.includes("Очередь изменилась") && f.includes("уточни  @image.png"),
      2000,
    );
    expect(send).not.toHaveBeenCalled();
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0]?.[1]).toMatchObject({
      action: "send",
      now: true,
      source: "tui",
      body: { content, workdir: project, expected_profile: null },
    });
  });
});

describe("финальное ревью фазы 5b", () => {
  test("A1: 20 дельт стриминга не перерисовывают оболочку, сайдбар, баннер, статус и поле", async () => {
    const counts = new Map<PanelName, number>();
    const probe = (name: PanelName) => counts.set(name, (counts.get(name) ?? 0) + 1);
    // шаги стриминга открывает тест: каждая дельта — отдельный кадр
    const steps = Array.from({ length: 21 }, () => Promise.withResolvers<void>());
    const streaming: Provider = {
      name: "fake",
      async *stream(request: ModelRequest) {
        for (let i = 0; i < 20; i++) {
          await steps[i]?.promise;
          if (request.signal.aborted) return;
          yield { type: "text_delta", text: `d${i} ` };
        }
        await steps[20]?.promise;
        yield { type: "stop", reason: "end" };
      },
    };
    const { setup: s } = await start({
      server: { wrap: () => streaming },
      // опрос `/agents` перечитывает список сессий — в этом тесте он не нужен
      props: { pollMs: 3_600_000 },
      probe,
    });
    try {
      await streamDeltas(s, steps, counts);
    } finally {
      // ход доходит до конца и при падении проверки: сервер не ждёт его вечно
      for (const step of steps) step.resolve();
    }
    await frameUntil(s, (f) => !f.includes("Luna думает") && f.includes("d19"));
  });

  /** Отправить ход и провести 20 дельт по шагам; панели не перерисовываются. */
  async function streamDeltas(
    s: Setup,
    steps: ReadonlyArray<PromiseWithResolvers<void>>,
    counts: Map<PanelName, number>,
  ): Promise<void> {
    await type(s, "поток");
    await enter(s);
    steps[0]?.resolve();
    await frameUntil(s, (f) => f.includes("d0"));
    // ход начался: дать улечься обновлениям начала хода (busy, список сессий)
    await act(async () => {
      await Bun.sleep(300);
    });
    await draw(s);
    const before = new Map(counts);
    for (const name of ["shell", "sidebar", "banner", "status", "input", "footer"] as const) {
      expect(before.get(name) ?? 0).toBeGreaterThan(0);
    }
    for (let i = 1; i < 20; i++) {
      steps[i]?.resolve();
      await frameUntil(s, (f) => f.includes(`d${i}`));
    }
    expect(s.captureCharFrame()).toContain("d19");
    expect(counts).toEqual(before);
  }

  test("A5: сайдбар спрятался автоматически — фокус вернулся в поле ввода", async () => {
    const { setup: s } = await start({ width: 100, height: 30 });
    await press(s, () => s.mockInput.pressTab());
    await type(s, "zz");
    expect(s.captureCharFrame()).not.toContain("zz");
    await act(async () => {
      s.resize(79, 30);
    });
    await frameUntil(s, (f) => !f.includes("+ новая сессия"));
    await act(async () => {
      s.resize(100, 30);
    });
    await frameUntil(s, (f) => f.includes("+ новая сессия"));
    // фокус не «ожил» в сайдбаре: ввод идёт в поле
    await type(s, "ok");
    await frameUntil(s, (f) => f.includes("│  ok"));
  });
});
