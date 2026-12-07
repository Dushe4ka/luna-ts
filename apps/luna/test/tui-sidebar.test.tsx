/**
 * Сайдбар сессий TUI (перенос `PY/luna/tui/sidebar_sessions.py`, тесты
 * `PY/tests/test_tui_sidebars.py`): заголовок папки, «+ новая сессия», группы по дням, метки
 * бегущих сессий, текущая сессия, клавиши при фокусе.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type Scheduler, type SessionsClient, SessionsStore } from "@luna/react";
import { type CapturedSpan, TextAttributes } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { act, type ReactNode, useState } from "react";
import { THUMB_CHAR } from "../src/tui/scroll.tsx";
import { NO_SESSIONS, SessionsSidebar, shortPath } from "../src/tui/sidebar.tsx";
import { buildTuiTheme, ThemeContext, type TuiTheme } from "../src/tui/theme.ts";
import { loadThemes } from "../src/ui/themes/index.ts";

const home = mkdtempSync(join(tmpdir(), "luna-tui-sidebar-"));
const project = join(home, "Luna_pi");
mkdirSync(project);
afterAll(() => rmSync(home, { recursive: true, force: true }));

const THEMES = loadThemes({ HOME: home, XDG_CONFIG_HOME: join(home, "cfg") }).themes;
const DARK: TuiTheme = buildTuiTheme(
  THEMES.find((t) => t.id === "moonlight") ?? (THEMES[0] as (typeof THEMES)[number]),
);

/** Планировщик, который сбрасывается вручную в `act`. */
class ManualScheduler implements Scheduler {
  private queue: Array<() => void> = [];
  schedule(fn: () => void): () => void {
    this.queue.push(fn);
    return () => {
      this.queue = this.queue.filter((f) => f !== fn);
    };
  }
  flush(): void {
    const q = this.queue;
    this.queue = [];
    for (const fn of q) fn();
  }
}

const ROWS = [
  {
    id: "t1",
    title: "fix the bug in toolguard",
    group: "today",
    relative_time: "11м",
    running: true,
  },
  {
    id: "t2",
    title: "фоновая индексация",
    group: "today",
    relative_time: "14:02",
    running: true,
    background: true,
  },
  { id: "t3", title: "вчерашний вопрос", group: "yesterday", relative_time: "вт", running: false },
  {
    id: "t4",
    title: "очень длинное название старой сессии, которое не влезет",
    group: "older",
    relative_time: "25 сен",
    running: false,
  },
];

function clientOf(rows: Record<string, unknown>[]): SessionsClient {
  return {
    async listSessions() {
      return [...rows];
    },
    async createSession() {
      return "new";
    },
    async deleteSession() {},
  };
}

interface Calls {
  selected: string[];
  created: number;
}

interface Handle {
  setCurrent?: (id: string) => void;
}

function Host(props: {
  store: SessionsStore;
  calls: Calls;
  handle: Handle;
  focused?: boolean;
  workdir?: string;
  theme?: TuiTheme;
}): ReactNode {
  const [current, setCurrent] = useState("t1");
  props.handle.setCurrent = setCurrent;
  return (
    <ThemeContext.Provider value={props.theme ?? DARK}>
      <box flexDirection="row" width="100%" height="100%">
        <SessionsSidebar
          store={props.store}
          workdir={props.workdir ?? project}
          currentId={current}
          focused={props.focused ?? false}
          onSelect={(id) => props.calls.selected.push(id)}
          onNew={() => {
            props.calls.created += 1;
          }}
        />
        <box flexGrow={1} />
      </box>
    </ThemeContext.Provider>
  );
}

type Setup = Awaited<ReturnType<typeof testRender>>;

async function withSidebar(
  opts: {
    focused?: boolean;
    workdir?: string;
    rows?: Record<string, unknown>[];
    height?: number;
    theme?: TuiTheme;
  },
  run: (
    setup: Setup,
    calls: Calls,
    handle: Handle,
    flush: () => Promise<void>,
    store: SessionsStore,
  ) => Promise<void>,
): Promise<void> {
  const scheduler = new ManualScheduler();
  const store = new SessionsStore({
    client: clientOf(opts.rows ?? ROWS),
    workdir: project,
    scheduler,
  });
  const calls: Calls = { selected: [], created: 0 };
  const handle: Handle = {};
  const setup = await testRender(
    <Host
      store={store}
      calls={calls}
      handle={handle}
      {...(opts.focused !== undefined ? { focused: opts.focused } : {})}
      {...(opts.workdir !== undefined ? { workdir: opts.workdir } : {})}
      {...(opts.theme !== undefined ? { theme: opts.theme } : {})}
    />,
    { width: 50, height: opts.height ?? 20 },
  );
  const flush = async () => {
    await act(async () => {
      await Bun.sleep(5);
      scheduler.flush();
    });
    // размеры строк (`onSizeChange`) приходят при отрисовке и меняют состояние
    await act(async () => {
      await setup.renderOnce();
    });
    await setup.renderOnce();
  };
  try {
    await act(async () => {
      await setup.renderOnce();
    });
    await flush(); // сайдбар сам вызывает refresh при монтировании
    await run(setup, calls, handle, flush, store);
  } finally {
    act(() => setup.renderer.destroy());
    store.dispose();
  }
}

/** Левые 29 колонок кадра: сайдбар без разделителя справа. */
function sidebarRows(setup: Setup): string[] {
  return setup
    .captureCharFrame()
    .split("\n")
    .map((r) => [...r].slice(0, 29).join(""));
}

/** Клавиши внутри `act` (обработчик меняет состояние React), затем эффекты и кадр. */
async function keys(setup: Setup, fn: () => void): Promise<void> {
  act(fn);
  await act(async () => {
    await setup.renderOnce();
  });
  await setup.renderOnce();
}

function cellsOf(spans: { lines: { spans: CapturedSpan[] }[] }) {
  return spans.lines.map((line) =>
    line.spans.flatMap((span) =>
      [...span.text].map((ch) => ({ ch, fg: span.fg, bg: span.bg, attributes: span.attributes })),
    ),
  );
}

describe("shortPath", () => {
  test("~ вместо домашней папки, обрезка слева до ширины", () => {
    expect(shortPath(join(home, "a", "b"), 30, home)).toBe(["~", "a", "b"].join(sep));
    const long = shortPath(join(home, "x".repeat(50)), 20, home);
    expect([...long].length).toBe(20);
    expect(long.startsWith("…")).toBe(true);
    expect(shortPath(home, 30, home)).toBe("~");
    expect(shortPath(`${home}-other`, 80, home)).toBe(`${home}-other`);
  });
});

describe("SessionsSidebar", () => {
  test("снапшот: заголовок, новая сессия, три группы, текущая сессия", async () => {
    await withSidebar({}, async (setup) => {
      const rows = sidebarRows(setup);
      // строка пути зависит от временной папки — в снимке заменена
      expect(rows.slice(0, 13).map((r, i) => (i === 1 ? "<путь>" : r))).toMatchSnapshot();
      expect(rows[0]?.trimEnd()).toBe(" ◐ Luna_pi");
      expect(rows[1]?.trimEnd()).toBe(` ${shortPath(project, 28)}`);
      const text = rows.join("\n");
      expect(text).toContain("+ новая сессия");
      expect(text).toContain("СЕГОДНЯ");
      expect(text).toContain("ВЧЕРА");
      expect(text).toContain("РАНЕЕ");
      expect(text).not.toContain("НА ЭТОЙ НЕДЕЛЕ");
    });
  });

  test("метки: ● бегущая, ◌ фоновая; время справа", async () => {
    await withSidebar({}, async (setup) => {
      const rows = sidebarRows(setup);
      const running = rows.find((r) => r.includes("fix the bug"));
      const bg = rows.find((r) => r.includes("фоновая"));
      const idle = rows.find((r) => r.includes("вчерашний"));
      expect(running).toMatch(/● fix the bug/);
      expect(bg).toMatch(/◌ фоновая индексация/);
      expect(idle).not.toMatch(/[●◌]/);
      // время прижато к правому краю: колонка 27, дальше отступ 1 и разделитель
      expect(running?.slice(0, 28).endsWith("11м")).toBe(true);
      expect(idle?.slice(0, 28).endsWith("вт")).toBe(true);
    });
  });

  test("длинное название обрезается с многоточием, время видно", async () => {
    await withSidebar({}, async (setup) => {
      const row = sidebarRows(setup).find((r) => r.includes("очень длинное"));
      expect(row).toContain("…");
      expect(row?.slice(0, 28).endsWith("25 сен")).toBe(true);
    });
  });

  test("текущая сессия: фон element и полоса primary; следует за currentId", async () => {
    await withSidebar({}, async (setup, _calls, handle) => {
      const at = (title: string) => {
        const idx = sidebarRows(setup).findIndex((r) => r.includes(title));
        return cellsOf(setup.captureSpans())[idx] ?? [];
      };
      let cur = at("fix the bug");
      expect(cur[0]?.ch).toBe("▌");
      expect(cur[0]?.fg.equals(DARK.color.primary)).toBe(true);
      expect(cur[5]?.bg.equals(DARK.color.element)).toBe(true);
      expect(at("вчерашний")[5]?.bg.equals(DARK.color.panel)).toBe(true);
      act(() => handle.setCurrent?.("t3"));
      // полоса меняет ширину названия — `onSizeChange` придёт на отрисовке
      await act(async () => {
        await setup.renderOnce();
      });
      await setup.renderOnce();
      cur = at("вчерашний");
      expect(cur[0]?.ch).toBe("▌");
      expect(cur[5]?.bg.equals(DARK.color.element)).toBe(true);
      expect(at("fix the bug")[0]?.ch).not.toBe("▌");
    });
  });

  test("фон сайдбара — panel, справа разделитель цвета border", async () => {
    await withSidebar({}, async (setup) => {
      const cells = cellsOf(setup.captureSpans());
      expect(cells[0]?.[1]?.bg.equals(DARK.color.panel)).toBe(true);
      expect(cells[0]?.[29]?.ch).toBe("│");
      expect(cells[0]?.[29]?.fg.equals(DARK.color.border)).toBe(true);
    });
  });

  test("заголовок — настоящее имя папки для относительного пути", async () => {
    const prev = process.cwd();
    process.chdir(project);
    try {
      await withSidebar({ workdir: "." }, async (setup) => {
        expect(sidebarRows(setup)[0]?.trimEnd()).toBe(" ◐ Luna_pi");
      });
    } finally {
      process.chdir(prev);
    }
  });

  test("Up/Down/Enter при фокусе: новая сессия и выбор", async () => {
    await withSidebar({ focused: true }, async (setup, calls) => {
      await keys(setup, () => setup.mockInput.pressEnter());
      expect(calls.created).toBe(1);
      await keys(setup, () => {
        setup.mockInput.pressArrow("down");
        setup.mockInput.pressArrow("down");
        setup.mockInput.pressEnter();
      });
      expect(calls.selected).toEqual(["t2"]);
      await keys(setup, () => {
        for (let i = 0; i < 10; i++) setup.mockInput.pressArrow("down");
        setup.mockInput.pressEnter();
        setup.mockInput.pressArrow("up");
        setup.mockInput.pressEnter();
      });
      expect(calls.selected).toEqual(["t2", "t4", "t3"]);
    });
  });

  test("текущая строка: метка и время цветом text (`.-current Label`)", async () => {
    await withSidebar({}, async (setup) => {
      const idx = sidebarRows(setup).findIndex((r) => r.includes("fix the bug"));
      const cells = cellsOf(setup.captureSpans())[idx] ?? [];
      const mark = cells.findIndex((c) => c.ch === "●");
      expect(cells[mark]?.fg.equals(DARK.color.text)).toBe(true);
      const time = cells.findIndex((c) => c.ch === "м");
      expect(cells[time]?.fg.equals(DARK.color.text)).toBe(true);
      // у обычной бегущей — muted для ◌ и времени
      const other = cellsOf(setup.captureSpans())[idx + 1] ?? [];
      expect(other[other.findIndex((c) => c.ch === "◌")]?.fg.equals(DARK.color.muted)).toBe(true);
    });
  });

  test("Enter на цифровой клавиатуре (kpenter) тоже выбирает", async () => {
    await withSidebar({ focused: true }, async (setup, calls) => {
      // kitty: `ESC [ 57414 u` — KP_Enter
      await keys(setup, () => setup.renderer.stdin.emit("data", Buffer.from("\x1b[57414u")));
      expect(calls.created).toBe(1);
    });
  });

  test("курсор остаётся на той же сессии после refresh", async () => {
    const rows: Record<string, unknown>[] = [...ROWS];
    await withSidebar({ focused: true, rows }, async (setup, calls, _handle, flush, store) => {
      await keys(setup, () => {
        setup.mockInput.pressArrow("down");
        setup.mockInput.pressArrow("down");
      });
      // сверху появилась новая сессия: номер строки под курсором сдвинулся, id — нет
      rows.unshift({
        id: "t0",
        title: "новая",
        group: "today",
        relative_time: "1м",
        running: false,
      });
      await act(async () => {
        await store.refresh();
      });
      await flush();
      await keys(setup, () => setup.mockInput.pressEnter());
      expect(calls.selected).toEqual(["t2"]);
      await keys(setup, () => {
        setup.mockInput.pressArrow("up");
        setup.mockInput.pressEnter();
      });
      expect(calls.selected).toEqual(["t2", "t1"]);
    });
  });

  test("выделение курсора видно только при фокусе", async () => {
    await withSidebar({ focused: true }, async (setup) => {
      const idx = sidebarRows(setup).findIndex((r) => r.includes("+ новая сессия"));
      const cells = cellsOf(setup.captureSpans())[idx] ?? [];
      expect(cells[3]?.bg.equals(DARK.color.primary)).toBe(true);
    });
    await withSidebar({ focused: false }, async (setup) => {
      const idx = sidebarRows(setup).findIndex((r) => r.includes("+ новая сессия"));
      const cells = cellsOf(setup.captureSpans())[idx] ?? [];
      expect(cells[3]?.bg.equals(DARK.color.panel)).toBe(true);
    });
  });

  test("без фокуса клавиши не обрабатываются", async () => {
    await withSidebar({ focused: false }, async (setup, calls) => {
      await keys(setup, () => setup.mockInput.pressEnter());
      expect(calls.created).toBe(0);
    });
  });

  test("название сессии — литерал", async () => {
    const rows = [
      { id: "e", title: "a\u001b[2Jb [x]", group: "today", relative_time: "1м", running: false },
    ];
    await withSidebar({ rows }, async (setup) => {
      expect(sidebarRows(setup).join("\n")).toContain("ab [x]");
    });
  });

  test("длинный список прокручивается за курсором", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: `s${i}`,
      title: `сессия ${i}`,
      group: "today",
      relative_time: "1м",
      running: false,
    }));
    await withSidebar({ focused: true, rows: many, height: 12 }, async (setup, calls) => {
      await keys(setup, () => {
        for (let i = 0; i < 30; i++) setup.mockInput.pressArrow("down");
      });
      expect(sidebarRows(setup).join("\n")).toContain("сессия 29");
      await keys(setup, () => setup.mockInput.pressEnter());
      expect(calls.selected).toEqual(["s29"]);
    });
  });
});

describe("SessionsSidebar: полировка", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({
    id: `s${i}`,
    title: `сессия ${i}`,
    group: "today",
    relative_time: "1м",
    running: false,
  }));

  test("тихая полоса прокрутки: тонкий «▐» цвета muted на фоне panel, без столбца «█»", async () => {
    await withSidebar({ rows: many, height: 12 }, async (setup) => {
      const rows = sidebarRows(setup);
      expect(rows.join("\n")).not.toMatch(/[█▀▄]/);
      const cells = cellsOf(setup.captureSpans());
      const thumbs = cells.flatMap((row, y) =>
        row.map((cell, x) => ({ ...cell, x, y })).filter((c) => c.ch === THUMB_CHAR),
      );
      expect(thumbs.length).toBeGreaterThan(0);
      for (const thumb of thumbs) {
        expect(thumb.x).toBeLessThan(29); // внутри сайдбара, левее разделителя
        expect(thumb.fg.equals(DARK.color.muted)).toBe(true);
        expect(thumb.bg.equals(DARK.color.panel)).toBe(true);
      }
    });
  });

  test("короткий список — полосы нет", async () => {
    await withSidebar({}, async (setup) => {
      expect(sidebarRows(setup).join("\n")).not.toContain(THUMB_CHAR);
    });
  });

  test("пусто: заголовок папки и «+ новая сессия ^n», без пустых групп", async () => {
    await withSidebar({ rows: [] }, async (setup) => {
      const text = sidebarRows(setup).join("\n");
      expect(text).toContain("◐ Luna_pi");
      expect(text).toMatch(/\+ новая сессия\s+\^n/);
      expect(text).not.toMatch(/СЕГОДНЯ|ВЧЕРА|РАНЕЕ/);
    });
  });

  for (const spec of THEMES) {
    test(`курсор виден в теме ${spec.id}: фон primary, текст on_primary`, async () => {
      const theme = buildTuiTheme(spec);
      await withSidebar({ focused: true, theme }, async (setup) => {
        const idx = sidebarRows(setup).findIndex((r) => r.includes("+ новая сессия"));
        const row = cellsOf(setup.captureSpans())[idx] ?? [];
        const plus = row.find((c) => c.ch === "+");
        expect(plus?.bg.equals(theme.color.primary)).toBe(true);
        expect(plus?.fg.equals(theme.color.on_primary)).toBe(true);
        expect(theme.color.primary.equals(theme.color.panel)).toBe(false);
      });
    });
  }
});

describe("SessionsSidebar: финальное ревью (A2, B2, B3)", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({
    id: `s${i}`,
    title: `сессия ${i}`,
    group: "today",
    relative_time: "1м",
    running: false,
  }));

  test("A2: прокрутка колесом не возвращается к курсору после refresh", async () => {
    await withSidebar(
      { focused: true, rows: many, height: 12 },
      async (setup, _c, _h, flush, store) => {
        expect(sidebarRows(setup).join("\n")).toContain("+ новая сессия");
        for (let i = 0; i < 10; i++) {
          await act(async () => {
            await setup.mockMouse.scroll(5, 6, "down");
          });
        }
        await flush();
        const scrolled = sidebarRows(setup).join("\n");
        expect(scrolled).not.toContain("+ новая сессия");
        // перечитанный список (опрос, конец хода) перерисовывает сайдбар — прокрутка остаётся
        await act(async () => {
          await store.refresh();
        });
        await flush();
        await flush();
        expect(sidebarRows(setup).join("\n")).not.toContain("+ новая сессия");
        // движение курсора по-прежнему прокручивает к нему
        await keys(setup, () => setup.mockInput.pressArrow("down"));
        expect(sidebarRows(setup).join("\n")).toContain("сессия 0 ");
      },
    );
  });

  test("B2: пустой список — тусклая строка «Сессий пока нет»", async () => {
    await withSidebar({ rows: [] }, async (setup) => {
      const rows = sidebarRows(setup);
      const y = rows.findIndex((r) => r.includes(NO_SESSIONS));
      expect(y).toBeGreaterThan(rows.findIndex((r) => r.includes("+ новая сессия")));
      const cell = (cellsOf(setup.captureSpans())[y] ?? []).find((c) => c.ch === "С");
      expect(cell?.fg.equals(DARK.color.muted)).toBe(true);
    });
    await withSidebar({}, async (setup) => {
      expect(sidebarRows(setup).join("\n")).not.toContain(NO_SESSIONS);
    });
  });

  for (const spec of THEMES) {
    test(`B3: строка под курсором жирная, остальные — нет (тема ${spec.id})`, async () => {
      const theme = buildTuiTheme(spec);
      await withSidebar({ focused: true, theme }, async (setup) => {
        await keys(setup, () => setup.mockInput.pressArrow("down"));
        const rows = sidebarRows(setup);
        const cells = cellsOf(setup.captureSpans());
        const bold = (y: number, ch: string) =>
          ((cells[y] ?? []).find((c) => c.ch === ch)?.attributes ?? 0) & TextAttributes.BOLD;
        const cursorY = rows.findIndex((r) => r.includes("fix the bug"));
        const otherY = rows.findIndex((r) => r.includes("фоновая индексация"));
        const newY = rows.findIndex((r) => r.includes("+ новая сессия"));
        // название, метка и время строки под курсором — жирные
        expect(bold(cursorY, "f")).toBeTruthy();
        expect(bold(cursorY, "●")).toBeTruthy();
        expect(bold(cursorY, "1")).toBeTruthy();
        expect(bold(otherY, "ф")).toBeFalsy();
        expect(bold(newY, "+")).toBeFalsy();
      });
    });
  }
});
