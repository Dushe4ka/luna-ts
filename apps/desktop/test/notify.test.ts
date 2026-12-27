import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectRow, SessionStatusRow, StreamEvent } from "@luna/client";
import {
  balloonFor,
  type NotifierClient,
  NSIS_UNINSTALLER,
  noticeChannel,
  noticeFor,
  remember,
  StreamNotifier,
  type TaskNotice,
} from "../src/main/notify.ts";

/** Поток, в который тест кладёт события; `end()` обрывает его (как пропажа связи). */
class FakeStream {
  private queue: Array<StreamEvent | null> = [];
  private wake: (() => void) | null = null;
  opened = 0;

  push(event: StreamEvent | null): void {
    this.queue.push(event);
    this.wake?.();
  }

  end(): void {
    this.push(null);
  }

  async *open(signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    this.opened += 1;
    const onAbort = () => this.wake?.();
    signal?.addEventListener("abort", onAbort);
    try {
      while (!signal?.aborted) {
        const next = this.queue.shift();
        if (next === null) return;
        if (next !== undefined) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        this.wake = null;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

const PROJECTS: ProjectRow[] = [
  {
    workdir: "/w/site",
    name: "Сайт",
    kind: "project",
    exists: true,
    counts: { running: 0, queued: 0, waiting: 0, done: 0, error: 0 },
  },
];

function client(stream: FakeStream): NotifierClient {
  return {
    stream: (signal) => stream.open(signal),
    listProjects: async () => PROJECTS,
  };
}

const row = (
  id: string,
  status: SessionStatusRow["status"],
  extra: Partial<SessionStatusRow> = {},
): SessionStatusRow => ({
  id,
  workdir: "/w/site",
  title: "Починить вход",
  status,
  updated: 1,
  ...extra,
});

test("напоминание указывает тему вместо названия старого диалога", () => {
  expect(
    noticeFor(row("r", "done", { reminder: true, scheduledTitle: "Выпить кофе" }), new Map()),
  ).toMatchObject({ title: "Напоминание · site", body: "Выпить кофе", sessionId: "r" });
});

const status = (session: SessionStatusRow): StreamEvent => ({ event: "session_status", session });
const snapshot = (...sessions: SessionStatusRow[]): StreamEvent => ({
  event: "snapshot",
  sessions,
});

/** Дать потоку и обработчику пройти. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(focused = true) {
  const shown: TaskNotice[] = [];
  const stream = new FakeStream();
  const state = { focused };
  const notifier = new StreamNotifier({
    show: (n) => shown.push(n),
    focused: () => state.focused,
    delay: async () => {},
  });
  notifier.connect(client(stream));
  return { shown, stream, notifier, state };
}

describe("канал уведомлений: портативный .zip на Windows", () => {
  const exePath = "C:\\Users\\me\\Luna\\Luna.exe";
  const uninstaller = "C:\\Users\\me\\Luna\\Uninstall Luna.exe";
  const at = (paths: string[]) => (p: string) => paths.includes(p);

  test("установка NSIS (деинсталлятор рядом) — системные уведомления", () => {
    expect(
      noticeChannel({ platform: "win32", isPackaged: true, exePath, exists: at([uninstaller]) }),
    ).toBe("toast");
  });

  test("портативный .zip (деинсталлятора нет) — подсказка трея", () => {
    expect(noticeChannel({ platform: "win32", isPackaged: true, exePath, exists: at([]) })).toBe(
      "balloon",
    );
  });

  test("macOS, Linux и разработка — системные уведомления", () => {
    const none = at([]);
    expect(noticeChannel({ platform: "darwin", isPackaged: true, exePath, exists: none })).toBe(
      "toast",
    );
    expect(noticeChannel({ platform: "linux", isPackaged: true, exePath, exists: none })).toBe(
      "toast",
    );
    expect(noticeChannel({ platform: "win32", isPackaged: false, exePath, exists: none })).toBe(
      "toast",
    );
  });

  test("имя деинсталлятора — как у electron-builder для productName", () => {
    const yml = readFileSync(join(import.meta.dir, "../electron-builder.yml"), "utf8");
    const product = (Bun.YAML.parse(yml) as { productName: string }).productName;
    expect(NSIS_UNINSTALLER).toBe(`Uninstall ${product}.exe`);
  });

  test("текст подсказки трея никогда не пустой", () => {
    const base = { sessionId: "s", workdir: "/p", title: "Нужно решение · p: t" };
    expect(balloonFor({ ...base, kind: "waiting", body: "" })).toEqual({
      title: "Нужно решение · p: t",
      content: "Luna ждёт вашего решения.",
    });
    expect(balloonFor({ ...base, kind: "done", body: "" }).content).toBe("Задача выполнена.");
    expect(balloonFor({ ...base, kind: "error", body: "Нет ключа" }).content).toBe("Нет ключа");
  });
});

describe("тексты уведомлений", () => {
  test("решение, готово, ошибка; пустое имя задачи и неизвестный проект", () => {
    const names = new Map([["/w/site", "Сайт"]]);
    expect(noticeFor(row("a", "waiting"), names)?.title).toBe(
      "Нужно решение · Сайт: Починить вход",
    );
    expect(noticeFor(row("a", "done"), names)?.title).toBe("Готово · Сайт: Починить вход");
    const err = noticeFor(row("a", "error", { error: "нет ключа" }), names);
    expect(err?.title).toBe("Ошибка · Сайт: Починить вход");
    expect(err?.body).toBe("нет ключа");
    expect(noticeFor(row("a", "running"), names)).toBeNull();
    expect(
      noticeFor(row("a", "done", { title: "  ", workdir: "C:\\work\\shop" }), names)?.title,
    ).toBe("Готово · shop: Новая задача");
  });
});

describe("StreamNotifier", () => {
  test("один чат, разные отправители. Тихий ход виден в счётчике, баннеры получает только локальный", async () => {
    const { shown, stream, notifier } = setup(false);
    const phone = { noticeRunId: "phone", silent: true };
    const local = { noticeRunId: "local" };
    stream.push(snapshot(row("chat", "idle")));
    stream.push(status(row("chat", "running", phone)));
    stream.push(status(row("chat", "waiting", phone)));
    await flush();
    expect(notifier.running()).toBe(1);
    expect(shown).toEqual([]);
    stream.push(status(row("chat", "error", phone)));
    stream.push(status(row("chat", "running", local)));
    stream.push(status(row("chat", "waiting", local)));
    stream.push(status(row("chat", "done", local)));
    stream.push(status(row("chat", "running", phone)));
    stream.push(status(row("chat", "done", phone)));
    await flush();
    expect(shown.map((n) => n.kind)).toEqual(["waiting", "done"]);
    expect(notifier.running()).toBe(0);
    notifier.stop();
  });

  test("при восстановлении одинаковый статус нового запуска уведомляет один раз", async () => {
    const { shown, stream, notifier } = setup(false);
    stream.push(snapshot(row("chat", "running")));
    stream.end();
    stream.push(snapshot(row("chat", "error", { noticeRunId: "phone", silent: true })));
    stream.end();
    const error = row("chat", "error", { noticeRunId: "local", error: "нет ключа" });
    stream.push(snapshot(error));
    stream.push(status({ ...error, updated: 2 }));
    stream.end();
    stream.push(snapshot(error));
    stream.end();
    stream.push(snapshot(row("chat", "error", { noticeRunId: "next", error: "Ошибка модели" })));
    await flush();
    expect(shown.map((n) => n.body)).toEqual(["нет ключа", "Ошибка модели"]);
    notifier.stop();
  });

  test("восстановленное ожидание не обходит silent, смена источника сохраняет локальное напоминание", async () => {
    const { shown, stream, notifier } = setup(false);
    stream.push(snapshot(row("chat", "running")));
    stream.end();
    stream.push(snapshot(row("chat", "waiting", { silent: true })));
    stream.push(status(row("chat", "done", { silent: true })));
    stream.end();
    stream.push(
      snapshot(row("chat", "done", { scheduledTitle: "Проверить отчёт", reminder: true })),
    );
    await flush();
    expect(shown.map((n) => n.body)).toEqual(["Проверить отчёт"]);
    notifier.stop();
  });

  test("переходы дают уведомления, снимок — нет, повтор того же статуса — нет", async () => {
    const { shown, stream, notifier } = setup(false);
    stream.push(snapshot(row("a", "waiting"), row("b", "running")));
    await flush();
    expect(shown).toEqual([]);
    expect(notifier.running()).toBe(2);

    stream.push(status(row("b", "waiting")));
    stream.push(status(row("b", "waiting", { updated: 2 })));
    stream.push(status(row("b", "running")));
    stream.push(status(row("b", "done")));
    stream.push(status(row("b", "done")));
    stream.push(status(row("a", "error", { error: "сбой" })));
    await flush();
    expect(shown.map((n) => [n.kind, n.sessionId])).toEqual([
      ["waiting", "b"],
      ["done", "b"],
      ["error", "a"],
    ]);
    expect(shown[0]).toMatchObject({
      title: "Нужно решение · Сайт: Починить вход",
      workdir: "/w/site",
    });
    expect(notifier.running()).toBe(0);
    notifier.stop();
  });

  test("сразу после входа уведомляем только о новых несброшенных результатах расписания", async () => {
    const { shown, stream, notifier } = setup(false);
    const due = { scheduledTitle: "Кофе", reminder: true, updated: Date.now() / 1000 };
    stream.push(
      snapshot(
        row("old", "done", { ...due, updated: 1 }),
        row("now", "done", due),
        row("silent", "done", { ...due, silent: true }),
        row("normal", "done", { updated: due.updated }),
      ),
    );
    stream.push(status(row("now", "done", due)));
    await flush();
    expect(shown.map((n) => n.sessionId)).toEqual(["now"]);
    notifier.stop();
  });

  test("первый снимок сверяет время завершения расписания, даже если позже правили холст", async () => {
    const { shown, stream, notifier } = setup(false);
    const now = Date.now() / 1000;
    const reminder = { scheduledTitle: "Кофе", reminder: true };
    stream.push(
      snapshot(
        row("canvas", "done", { ...reminder, noticeFinishedAt: now - 60, updated: now }),
        row("fresh", "done", { ...reminder, noticeFinishedAt: now, updated: now - 60 }),
        row("legacy", "done", { ...reminder, updated: now }),
      ),
    );
    await flush();
    expect(shown.map((n) => n.sessionId)).toEqual(["fresh", "legacy"]);
    notifier.stop();
  });

  test("перезапуск сервера не дублирует баннер расписания и не скрывает следующий запуск", async () => {
    const { shown, stream, notifier } = setup(false);
    const result = {
      scheduledTitle: "Пора на встречу",
      reminder: true,
      noticeRunId: "first",
      updated: Date.now() / 1000,
    };
    stream.push(snapshot(row("chat", "running")));
    stream.push(status(row("chat", "done", result)));
    await flush();
    expect(shown).toHaveLength(1);
    notifier.stop();
    const next = new FakeStream();
    notifier.connect(client(next));
    next.push(snapshot(row("chat", "done", result)));
    await flush();
    expect(shown).toHaveLength(1);
    next.push(status(row("chat", "done", { ...result, noticeRunId: "second" })));
    await flush();
    expect(shown).toHaveLength(2);
    notifier.stop();
  });

  test("задача, открытая в сфокусированном окне, не уведомляется", async () => {
    const { shown, stream, notifier, state } = setup(true);
    stream.push(snapshot(row("a", "running")));
    notifier.setOpenTask("a");
    stream.push(status(row("a", "waiting")));
    await flush();
    expect(shown).toEqual([]);

    // окно не в фокусе — уведомляем и об открытой
    state.focused = false;
    stream.push(status(row("a", "done")));
    await flush();
    // другая задача в фокусе — уведомляем
    state.focused = true;
    stream.push(status(row("c", "done")));
    await flush();
    expect(shown.map((n) => n.sessionId)).toEqual(["a", "c"]);

    notifier.setOpenTask(null);
    stream.push(status(row("a", "waiting")));
    await flush();
    expect(shown.map((n) => n.sessionId)).toEqual(["a", "c", "a"]);
    notifier.stop();
  });

  test("обрыв: переподключение; изменения за время обрыва уведомляются по новому снимку", async () => {
    const { shown, stream, notifier } = setup(false);
    stream.push(snapshot(row("a", "running")));
    await flush();
    stream.end();
    stream.push(snapshot(row("a", "done"), row("n", "waiting")));
    await flush();
    expect(stream.opened).toBe(2);
    expect(shown.map((n) => [n.kind, n.sessionId])).toEqual([
      ["done", "a"],
      ["waiting", "n"],
    ]);
    stream.push({ event: "session_removed", id: "n" });
    await flush();
    expect(notifier.running()).toBe(0);
    notifier.stop();
  });

  test("новое подключение заменяет прежний поток; stop — тишина", async () => {
    const { shown, stream, notifier } = setup(false);
    stream.push(snapshot(row("a", "running")));
    await flush();
    const second = new FakeStream();
    notifier.connect(client(second));
    stream.push(status(row("a", "done")));
    second.push(snapshot(row("a", "running")));
    await flush();
    expect(shown).toEqual([]);
    second.push(status(row("a", "done")));
    await flush();
    expect(shown).toHaveLength(1);

    notifier.stop();
    second.push(status(row("a", "error")));
    await flush();
    expect(shown).toHaveLength(1);
    expect(notifier.running()).toBe(0);
  });
});

test("remember: держит не больше cap последних, старые выбрасываются", () => {
  const live = new Set<number>();
  for (let i = 1; i <= 25; i++) remember(live, i, 20);
  expect(live.size).toBe(20);
  expect([...live][0]).toBe(6);
  expect(live.has(25)).toBe(true);
});

test("сброс при смене сервера: первый снимок нового сервера не даёт пачки уведомлений", async () => {
  const { shown, stream, notifier } = setup(false);
  stream.push(snapshot(row("a", "running"), row("b", "running")));
  await flush();
  notifier.stop();
  expect(notifier.running()).toBe(0);
  const next = new FakeStream();
  notifier.connect(client(next));
  next.push(snapshot(row("a", "done"), row("b", "error"), row("c", "waiting")));
  await flush();
  expect(shown).toEqual([]);
  expect(notifier.running()).toBe(1);
  notifier.stop();
});
