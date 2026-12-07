/**
 * Опрос `/agents` TUI (перенос опросных тестов `PY/tests/test_tui_background.py`): тосты конца
 * фоновых запусков и задач, перечитывание истории открытой сессии только у простаивающей
 * панели, «больше не отслеживается», наблюдение вне хода (R6) и условия тика.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { ServerError } from "@luna/client";
import { AgentsPoller, type AgentsPollHost, POLL_FAILED } from "../src/tui/agents-poll.ts";

const run = (status: string, sessionId = "s1", origin = "background") => ({
  session_id: sessionId,
  label: "bg",
  status,
  cost: 0,
  origin,
});

const task = (status: string, sessionId = "s1") => ({
  handle: "h1",
  label: "тесты",
  session_id: sessionId,
  status,
});

/** Хост с записью вызовов; `rows` — следующий ответ `/agents`. */
function host() {
  const calls = {
    toasts: [] as Array<[string, string]>,
    reloads: 0,
    refreshes: 0,
    watches: 0,
    agents: 0,
  };
  const state = {
    rows: { runs: [], tasks: [] } as Record<string, unknown>,
    busy: false,
    running: false,
    fail: null as Error | null,
  };
  const h: AgentsPollHost = {
    async agents() {
      calls.agents += 1;
      if (state.fail) throw state.fail;
      return state.rows;
    },
    openSessionId: () => "s1",
    isBusy: () => state.busy,
    sessionsRunning: () => state.running,
    toast: (text, level) => calls.toasts.push([text, level]),
    async refreshSessions() {
      calls.refreshes += 1;
    },
    async reloadHistory() {
      calls.reloads += 1;
    },
    watch: () => {
      calls.watches += 1;
    },
  };
  return { h, calls, state, poller: new AgentsPoller(h) };
}

describe("AgentsPoller (PY test_tui_background.py)", () => {
  test("законченный фоновый запуск — тост, список сессий перечитан", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [run("running", "s2")], tasks: [] };
    await poller.poll();
    state.rows = { runs: [{ ...run("done", "s2"), label: "индексация" }], tasks: [] };
    await poller.poll();
    expect(calls.toasts).toEqual([["Фоновая сессия «индексация» завершена", "info"]]);
    expect(calls.refreshes).toBe(2);
  });

  test("ошибка запуска — тост уровня error; отмена — «отменена»", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [run("running", "s2"), run("running", "s3")], tasks: [] };
    await poller.poll();
    state.rows = { runs: [run("failed", "s2"), run("cancelled", "s3")], tasks: [] };
    await poller.poll();
    expect(calls.toasts).toEqual([
      ["Фоновая сессия «bg» ошибка", "error"],
      ["Фоновая сессия «bg» отменена", "info"],
    ]);
  });

  test("законченная фоновая задача — тост один раз", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [], tasks: [task("running")] };
    await poller.poll();
    state.rows = { runs: [], tasks: [task("done")] };
    await poller.poll();
    await poller.poll();
    state.rows = { runs: [], tasks: [] };
    await poller.poll();
    expect(calls.toasts).toEqual([["Фоновая задача «тесты» завершена", "info"]]);
  });

  test("пропавшая из списка живая задача — завершена", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [], tasks: [task("running")] };
    await poller.poll();
    state.rows = { runs: [], tasks: [] };
    await poller.poll();
    expect(calls.toasts).toEqual([["Фоновая задача «тесты» завершена", "info"]]);
  });

  test("конец запуска открытой сессии перечитывает её историю", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [run("running")], tasks: [] };
    await poller.poll();
    state.rows = { runs: [run("done")], tasks: [] };
    await poller.poll();
    expect(calls.reloads).toBe(1);
  });

  test("перечитывание ждёт простаивающую панель", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [run("running")], tasks: [] };
    await poller.poll();
    state.busy = true;
    state.rows = { runs: [run("done")], tasks: [] };
    await poller.poll();
    expect(calls.reloads).toBe(0); // идущий ход не затирается
    state.busy = false;
    await poller.poll();
    expect(calls.reloads).toBe(1);
  });

  test("отложенное перечитывание случается и на тике без живой работы", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [run("running")], tasks: [] };
    await poller.tick(); // взведён при создании: первый тик опрашивает и снимает взвод
    state.busy = true;
    state.rows = { runs: [run("done")], tasks: [] };
    await poller.poll();
    state.busy = false;
    const before = calls.agents;
    await poller.tick();
    expect(calls.agents).toBe(before); // ничего не живо и не взведено: без запроса
    expect(calls.reloads).toBe(1);
  });

  test("запуск другой сессии историю открытой не перечитывает", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [run("running", "s2")], tasks: [] };
    await poller.poll();
    state.rows = { runs: [run("done", "s2")], tasks: [] };
    await poller.poll();
    expect(calls.reloads).toBe(0);
  });

  test("пропавший запуск — «больше не отслеживается» один раз, опрос останавливается", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [run("running")], tasks: [] };
    await poller.tick(); // взведён при создании
    state.rows = { runs: [], tasks: [] };
    await poller.tick();
    await poller.tick();
    expect(calls.toasts).toEqual([["Фоновая сессия «bg» больше не отслеживается", "info"]]);
    const before = calls.agents;
    await poller.tick();
    expect(calls.agents).toBe(before);
  });

  test("обычный ход с живой фоновой работой — ни тостов, ни перечитывания", async () => {
    const { calls, state, poller } = host();
    const turn = run("running", "s1", "message");
    state.rows = { runs: [turn], tasks: [task("running")] };
    await poller.poll();
    state.rows = { runs: [{ ...turn, status: "done" }], tasks: [task("running")] };
    await poller.poll();
    state.rows = { runs: [], tasks: [task("running")] };
    await poller.poll();
    expect(calls.reloads).toBe(0);
    expect(calls.toasts).toEqual([]);
  });

  test("ждущий запуск или живая задача открытой сессии — наблюдение вне хода (R6)", async () => {
    const { calls, state, poller } = host();
    state.rows = { runs: [run("waiting")], tasks: [] };
    await poller.poll();
    expect(calls.watches).toBe(1);
    state.rows = { runs: [], tasks: [task("running")] };
    await poller.poll();
    expect(calls.watches).toBe(2);
    state.rows = { runs: [run("waiting", "s2")], tasks: [task("running", "s2")] };
    await poller.poll();
    expect(calls.watches).toBe(2);
  });

  test("тик опрашивает, пока что-то живо, взведён или сайдбар видит бегущую сессию", async () => {
    const { calls, state, poller } = host();
    await poller.tick(); // взведён при создании
    expect(calls.agents).toBe(1);
    await poller.tick(); // ничего не живо
    expect(calls.agents).toBe(1);
    poller.arm();
    await poller.tick();
    expect(calls.agents).toBe(2);
    state.running = true;
    await poller.tick();
    expect(calls.agents).toBe(3);
  });

  test("ошибки опроса: один тост error на серию подряд, удачный опрос серию заканчивает", async () => {
    const { calls, state, poller } = host();
    const quiet = spyOn(console, "error");
    try {
      state.fail = new ServerError("cannot reach the Luna server: x");
      await poller.poll();
      await poller.poll();
      await poller.poll();
      expect(calls.toasts).toEqual([[`${POLL_FAILED}: Нет связи с сервером Luna: x`, "error"]]);
      // удачный опрос — серия кончилась; новая ошибка — снова тост
      state.fail = null;
      await poller.poll();
      state.fail = new Error("сломалось");
      await poller.poll();
      await poller.poll();
      expect(calls.toasts).toEqual([
        [`${POLL_FAILED}: Нет связи с сервером Luna: x`, "error"],
        [`${POLL_FAILED}: сломалось`, "error"],
      ]);
      // в перехваченную OpenTUI консоль ничего не пишется
      expect(quiet).not.toHaveBeenCalled();
    } finally {
      quiet.mockRestore();
    }
  });
});
