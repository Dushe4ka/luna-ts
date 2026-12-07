/**
 * Кадры экранов TUI для ревью дизайна (`critique` / `polish`, фаза 5b, задача 6).
 *
 * Рисует `LunaApp` в тест-рендерере против сервера протокола v1 в этом процессе (`createApp` +
 * `FakeProvider`, без сети, временные HOME/XDG/LUNA_DB) и записывает `captureCharFrame` каждого
 * экрана на тёмной (`moonlight`) и светлой (`daymoon`) теме в
 * `docs/superpowers/notes/2026-12-06-tui-frames.md`. Кадр — только символы: цвета в файле не
 * видны, их проверяют тесты через `captureSpans`.
 *
 * Это скрипт, не тест (`bun test` берёт только `*.test.*`): `bun apps/luna/test/tui-frames.ts`.
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type JsonObject, LunaClient } from "@luna/client";
import { FakeProvider, type ScriptItem } from "@luna/core";
import { MockTreeSitterClient } from "@opentui/core/testing";
import { testRender } from "@opentui/react/test-utils";
import { act, createElement } from "react";
import { shutdown } from "../src/server/app.ts";
import { LunaApp, type LunaAppProps } from "../src/tui/app.tsx";
import { TreeSitterContext } from "../src/tui/messages.tsx";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

type Setup = Awaited<ReturnType<typeof testRender>>;

const OUT = resolve(import.meta.dir, "../../../docs/superpowers/notes/2026-12-06-tui-frames.md");
const THEMES = ["moonlight", "daymoon"] as const;
const WIDTH = 100;
const HEIGHT = 30;

const mockTreeSitter = new MockTreeSitterClient({ autoResolveTimeout: 0 });

/** Длинная команда для модалки подтверждения (перенос строки и литералы разметки). */
const LONG_COMMAND =
  'find . -name "*.py" -not -path "./.venv/*" | xargs grep -n "TODO" | sort | uniq -c | ' +
  // `$` отдельно: литерал shell-команды, а не шаблон JS
  'sort -rn | head -50 && echo "[/]" $' +
  "{arr[$i]} **готово** > отчёт.txt";

/** Сессии для сайдбара: три группы по дням, бегущая и фоновая. */
function sidebarRows(current: string): JsonObject[] {
  return [
    { id: current, title: "почини тесты toolguard", group: "today", relative_time: "11м" },
    {
      id: "bg",
      title: "фоновая индексация проекта",
      group: "today",
      relative_time: "14:02",
      running: true,
      background: true,
    },
    {
      id: "run",
      title: "рефакторинг сервера",
      group: "today",
      relative_time: "13:40",
      running: true,
    },
    { id: "y1", title: "вчерашний вопрос про LSP", group: "yesterday", relative_time: "вт" },
    {
      id: "o1",
      title: "очень длинное название старой сессии, которое не влезет в сайдбар",
      group: "older",
      relative_time: "25 сен",
    },
  ];
}

interface Scenario {
  title: string;
  width?: number;
  height?: number;
  /** Сценарий `FakeProvider` для всех сессий. */
  script?: ScriptItem[];
  yolo?: boolean;
  /** Подменить список сессий (сайдбар с группами). */
  rows?: (current: string) => JsonObject[];
  /** Действия до кадра; возвращает предикат готового кадра. */
  act?: (s: Setup, ctx: { client: LunaClient; sessionId: string }) => Promise<void>;
  ready: (frame: string) => boolean;
  /** Сессия открыта (строка статуса); по умолчанию — `plan: off`. */
  opened?: (frame: string) => boolean;
}

async function draw(s: Setup): Promise<void> {
  await act(async () => {
    await s.renderOnce();
  });
}

async function frameUntil(s: Setup, pred: (f: string) => boolean, ms = 10_000): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    await act(async () => {
      await Bun.sleep(20);
    });
    await draw(s);
    const frame = s.captureCharFrame();
    if (pred(frame)) return frame;
    if (Date.now() > deadline) throw new Error(`кадр не дождался условия:\n${frame}`);
  }
}

async function press(s: Setup, fn: () => void | Promise<void>): Promise<void> {
  await act(async () => {
    await fn();
  });
  await draw(s);
}

async function command(s: Setup, line: string): Promise<void> {
  await press(s, () => s.mockInput.typeText(line));
  await press(s, () => s.mockInput.pressEnter());
}

const SCENARIOS: Scenario[] = [
  {
    title: "Пустой старт с баннером",
    ready: (f) => f.includes("plan: off"),
  },
  {
    title: "Лента после /clear (пустое состояние)",
    script: [FakeProvider.text("Ответ, который /clear уберёт.")],
    act: async (s) => {
      await command(s, "привет");
      await frameUntil(s, (f) => f.includes("Ответ, который"));
      await command(s, "/clear");
    },
    ready: (f) => f.includes("Лента очищена") && !f.includes("Ответ, который"),
  },
  {
    title: "Ход с инструментами (ok / ошибка / бежит)",
    yolo: true,
    script: [
      FakeProvider.call("read_file", { file_path: "README.md" }, "r1"),
      FakeProvider.call("read_file", { file_path: "нет-такого.txt" }, "r2"),
      FakeProvider.call("execute", { command: "sleep 30" }, "x1"),
      FakeProvider.text("Готово."),
    ],
    act: async (s) => command(s, "прочитай README и подожди"),
    ready: (f) => f.includes("sleep 30") && f.includes("нет-такого.txt"),
  },
  {
    title: "Модалка подтверждения: execute с длинной командой",
    script: [FakeProvider.call("execute", { command: LONG_COMMAND }, "x1")],
    act: async (s) => command(s, "найди TODO"),
    ready: (f) => f.includes("Разрешить всегда"),
  },
  {
    title: "Модалка подтверждения: edit_file с диффом",
    script: [
      FakeProvider.call(
        "edit_file",
        {
          file_path: "README.md",
          old_string: "# Демо\n\nСтарое описание.\n",
          new_string: "# Демо\n\nНовое описание проекта.\nЕщё строка.\n",
        },
        "e1",
      ),
    ],
    act: async (s) => command(s, "поправь README"),
    ready: (f) => f.includes("Разрешить всегда"),
  },
  {
    title: "Выбор темы (/theme)",
    act: async (s) => command(s, "/theme"),
    ready: (f) => f.includes("Тема оформления"),
  },
  {
    title: "Ввод ключа (/provider openai без ключа)",
    act: async (s) => command(s, "/provider openai"),
    ready: (f) => f.includes("Ключ для"),
  },
  {
    title: "Сайдбар: три группы по дням, бегущая и фоновая сессии",
    rows: sidebarRows,
    ready: (f) => f.includes("вчерашний вопрос") && f.includes("plan: off"),
  },
  {
    title: "Узкий терминал 60×20 после хода",
    width: 60,
    height: 20,
    script: [
      FakeProvider.text(
        "Короткий ответ в узком терминале: строки переносятся, поле ввода и строка статуса видны.",
      ),
    ],
    act: async (s) => command(s, "привет"),
    ready: (f) => f.includes("Короткий"),
  },
];

/** Клиент поверх `app.fetch`; `rows` подменяют список сессий. */
class FramesClient extends LunaClient {
  rows: ((current: string) => JsonObject[]) | null = null;
  current = "";
  override async listSessions(workdir: string): Promise<JsonObject[]> {
    if (this.rows !== null) return this.rows(this.current);
    return super.listSessions(workdir);
  }
}

async function capture(scenario: Scenario, theme: string): Promise<string> {
  const made = makeEnv("tui-frames-");
  const tmp = realpathSync.native(made.tmp);
  const env = { ...made.env, NO_MOTION: "1" };
  const project = join(tmp, "проект");
  mkdirSync(project);
  writeFileSync(join(project, "README.md"), "# Демо\n\nСтарое описание.\n");
  const server = makeApp(env, { default: scenario.script ?? [FakeProvider.text("ok")] });
  const client = new FramesClient({
    baseUrl: "http://luna.frames",
    token: "t",
    fetch: (input, init) => Promise.resolve(server.fetch(new Request(input, init))),
  });
  let setup: Setup | null = null;
  try {
    const sessionId = await client.createSession(project, scenario.yolo ? { yolo: true } : {});
    client.current = sessionId;
    client.rows = scenario.rows ?? null;
    const props: LunaAppProps = {
      client,
      workdir: project,
      sessionId,
      provider: "fake",
      model: "fake-model",
      themeChoice: theme,
      darkTerminal: theme === "moonlight",
      motion: false,
      env,
      pollMs: 100,
    };
    setup = await testRender(
      createElement(
        TreeSitterContext.Provider,
        { value: mockTreeSitter },
        createElement(LunaApp, props),
      ),
      { width: scenario.width ?? WIDTH, height: scenario.height ?? HEIGHT, exitOnCtrlC: false },
    );
    await frameUntil(setup, scenario.opened ?? ((f) => f.includes("plan: off")));
    await scenario.act?.(setup, { client, sessionId });
    const frame = await frameUntil(setup, scenario.ready);
    // идущий ход (бегущий `sleep`) не переживает кадр
    await client.cancel(sessionId).catch(() => false);
    return frame;
  } finally {
    const s = setup;
    if (s !== null) act(() => s.renderer.destroy());
    await client.close();
    await shutdown(server);
    cleanup(tmp);
  }
}

/** Кадр в блоке кода: хвостовые пробелы срезаны, рамка ширины — линейкой сверху. */
function fenced(frame: string, width: number): string {
  const lines = frame.split("\n").map((l) => l.trimEnd());
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return ["```text", "─".repeat(width), ...lines, "```"].join("\n");
}

async function main(): Promise<void> {
  const parts: string[] = [
    "# Кадры TUI для critique / polish (фаза 5b)",
    "",
    "Снято `bun apps/luna/test/tui-frames.ts`: `LunaApp` в тест-рендерере OpenTUI против " +
      "сервера в процессе (`FakeProvider`). Только символы кадра (`captureCharFrame`); цвета " +
      "проверяются тестами (`captureSpans`). Линейка над кадром — ширина терминала.",
    "",
    "Под модалкой экран закрыт сплошным фоном темы (решение пользователя B1, 2026-12-07): " +
      "вне модалки в кадре только пробелы, символы экрана под слоем не видны. Правый край " +
      "модалки задан только фоном, поэтому в кадре из символов его не видно. Это проверяют " +
      "тесты B1 в `tui-modals.test.tsx`: экран под слоем сплошь заполнен меткой, а в кадре её " +
      "нет ни внутри модалки, ни вокруг.",
    "",
  ];
  for (const scenario of SCENARIOS) {
    parts.push(`## ${scenario.title}`, "");
    for (const theme of THEMES) {
      const width = scenario.width ?? WIDTH;
      const height = scenario.height ?? HEIGHT;
      const frame = await capture(scenario, theme);
      parts.push(`### ${theme} · ${width}×${height}`, "", fenced(frame, width), "");
      process.stderr.write(`· ${scenario.title} · ${theme}\n`);
    }
  }
  writeFileSync(OUT, parts.join("\n"));
  process.stderr.write(`записано: ${OUT}\n`);
}

await main();
process.exit(0);
