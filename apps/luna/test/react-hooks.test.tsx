/**
 * Хуки `@luna/react` в живом рендерере OpenTUI (фаза 5a, задача 4): `useLunaSession` следит за
 * `SessionStore`, `useSessions` — за `SessionsStore`, `useCommands` отдаёт запасной список,
 * пока не пришёл список сервера.
 */
import { describe, expect, test } from "bun:test";
import type { CommandInfo } from "@luna/protocol";
import {
  FALLBACK_COMMANDS,
  type Scheduler,
  type SessionClient,
  SessionStore,
  type SessionsClient,
  SessionsStore,
  shallowEqual,
  useCommands,
  useLunaSession,
  useSessionSelector,
  useSessions,
} from "@luna/react";
import { testRender } from "@opentui/react/test-utils";
import { act, useState } from "react";

/** Ручной планировщик: «кадр» наступает, только когда тест вызывает `flush`. */
class ManualScheduler implements Scheduler {
  private queue: (() => void)[] = [];

  schedule(fn: () => void): () => void {
    this.queue.push(fn);
    return () => {
      this.queue = this.queue.filter((f) => f !== fn);
    };
  }

  flush(): void {
    const queue = this.queue;
    this.queue = [];
    for (const fn of queue) fn();
  }
}

/** Клиент сессии без HTTP: хукам он не нужен, только хранилищу. */
const idleClient: SessionClient = {
  async *send() {},
  async decide() {},
  async cancel() {
    return true;
  },
  async history() {
    return [];
  },
  async *attach() {},
  async runCommand() {
    return { text: "", notices: [] } as never;
  },
};

function LastText({ store }: { store: SessionStore }) {
  const view = useLunaSession(store);
  const last = view.items.at(-1);
  const text = last && "text" in last ? last.text : "(пусто)";
  return <text>{`${view.busy ? "…" : "·"} ${text}`}</text>;
}

/** Клиент команд без HTTP. */
type CommandsClient = { commands(workdir: string): Promise<CommandInfo[]> };

function CommandCount({ client }: { client: CommandsClient }) {
  const commands = useCommands(client, "/w");
  return <text>{`команд: ${commands.length} первая: ${commands[0]?.name ?? "-"}`}</text>;
}

/** Ответ `commands` по запросу: тест сам решает, когда и чем ответить. */
function deferredCommands() {
  const pending = new Map<string, (value: CommandInfo[]) => void>();
  const client: CommandsClient = {
    commands(workdir) {
      return new Promise((r) => {
        pending.set(workdir, r);
      });
    },
  };
  const answer = (workdir: string, name: string) =>
    pending.get(workdir)?.([{ name, help: "", kind: "prompt" }]);
  return { client, answer };
}

/** Переключатели снаружи теста: папка и показ дочернего компонента. */
const controls = {
  setWorkdir: (_: string) => {},
  setShown: (_: boolean) => {},
  renders: 0,
};

function SwitchingCommands({ client }: { client: CommandsClient }) {
  const [workdir, setWorkdir] = useState("/a");
  controls.setWorkdir = setWorkdir;
  const commands = useCommands(client, workdir);
  controls.renders += 1;
  return <text>{`${workdir}: ${commands.length} ${commands[0]?.name ?? "-"}`}</text>;
}

function Toggle({ client }: { client: CommandsClient }) {
  const [shown, setShown] = useState(true);
  controls.setShown = setShown;
  return shown ? <SwitchingCommands client={client} /> : <text>скрыто</text>;
}

/** Число рендеров компонента с выборкой `busy`. */
const selectorRenders = { count: 0 };

function BusyOnly({ store }: { store: SessionStore }) {
  const { busy } = useSessionSelector(store, (v) => ({ busy: v.busy }));
  selectorRenders.count += 1;
  return <text>{busy ? "занят" : "свободен"}</text>;
}

function Sessions({ store }: { store: SessionsStore }) {
  const view = useSessions(store);
  const lines = view.groups.map((g) => `${g.label}: ${g.rows.map((r) => r.title).join(",")}`);
  return <text>{view.loading ? "загрузка" : lines.join(" | ") || "нет"}</text>;
}

describe("хуки @luna/react в OpenTUI", () => {
  test("useSessionSelector: дельты текста не перерисовывают, смена выборки — да", async () => {
    const scheduler = new ManualScheduler();
    const store = new SessionStore({
      client: idleClient,
      sessionId: "s1",
      workdir: "/w",
      scheduler,
    });
    selectorRenders.count = 0;
    const setup = await testRender(<BusyOnly store={store} />, { width: 40, height: 3 });
    try {
      await setup.renderOnce();
      const start = selectorRenders.count;
      for (let i = 0; i < 5; i++) {
        store.apply({ event: "text_delta", text: `часть ${i} ` });
        act(() => scheduler.flush());
        await setup.renderOnce();
      }
      expect(selectorRenders.count).toBe(start);
      expect(setup.captureCharFrame()).toContain("свободен");
    } finally {
      act(() => setup.renderer.destroy());
      store.dispose();
    }
  });

  test("shallowEqual: те же ключи и значения по Object.is", () => {
    expect(shallowEqual({ a: 1, b: "x" }, { a: 1, b: "x" })).toBe(true);
    expect(shallowEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(shallowEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(shallowEqual({ a: [] }, { a: [] })).toBe(false);
    expect(shallowEqual(Number.NaN, Number.NaN)).toBe(true);
  });

  test("useLunaSession: кадр обновляется после text_delta и тика планировщика", async () => {
    const scheduler = new ManualScheduler();
    const store = new SessionStore({
      client: idleClient,
      sessionId: "s1",
      workdir: "/w",
      scheduler,
    });
    const setup = await testRender(<LastText store={store} />, { width: 40, height: 3 });
    try {
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("· (пусто)");
      store.apply({ event: "text_delta", text: "Привет, " });
      store.apply({ event: "text_delta", text: "мир" });
      act(() => scheduler.flush());
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("· Привет, мир");
    } finally {
      act(() => setup.renderer.destroy());
      store.dispose();
    }
  });

  test("useCommands: сначала FALLBACK_COMMANDS, затем список сервера", async () => {
    let resolve: (value: CommandInfo[]) => void = () => {};
    const workdirs: string[] = [];
    const client: CommandsClient = {
      commands(workdir) {
        workdirs.push(workdir);
        return new Promise((r) => {
          resolve = r;
        });
      },
    };
    const setup = await testRender(<CommandCount client={client} />, { width: 40, height: 3 });
    try {
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(
        `команд: ${FALLBACK_COMMANDS.length} первая: /help`,
      );
      await act(async () => {
        resolve([{ name: "/ship", help: "ship it", kind: "prompt" }]);
      });
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("команд: 1 первая: /ship");
      expect(workdirs).toEqual(["/w"]);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("useCommands: ошибка сервера — остаётся FALLBACK_COMMANDS", async () => {
    const client: CommandsClient = {
      async commands() {
        throw new Error("нет связи");
      },
    };
    const setup = await testRender(<CommandCount client={client} />, { width: 40, height: 3 });
    try {
      await act(async () => {});
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(`команд: ${FALLBACK_COMMANDS.length}`);
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("useCommands: поздний ответ для прежней папки отбрасывается", async () => {
    const { client, answer } = deferredCommands();
    const setup = await testRender(<SwitchingCommands client={client} />, {
      width: 40,
      height: 3,
    });
    try {
      await setup.renderOnce();
      act(() => controls.setWorkdir("/b"));
      await act(async () => {
        answer("/a", "/old");
      });
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(`/b: ${FALLBACK_COMMANDS.length} /help`);
      await act(async () => {
        answer("/b", "/new");
      });
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("/b: 1 /new");
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("useCommands: ответ после размонтирования отбрасывается", async () => {
    const { client, answer } = deferredCommands();
    const setup = await testRender(<Toggle client={client} />, { width: 40, height: 3 });
    try {
      await setup.renderOnce();
      act(() => controls.setShown(false));
      await setup.renderOnce();
      const renders = controls.renders;
      await act(async () => {
        answer("/a", "/late");
      });
      await setup.renderOnce();
      expect(controls.renders).toBe(renders);
      expect(setup.captureCharFrame()).toContain("скрыто");
    } finally {
      act(() => setup.renderer.destroy());
    }
  });

  test("useSessions: группы после refresh", async () => {
    const scheduler = new ManualScheduler();
    const client: SessionsClient = {
      async listSessions() {
        return [
          { id: "a", title: "раз", group: "today", relative_time: "1м", running: false },
          { id: "b", title: "два", group: "older", relative_time: "3 сен", running: false },
        ];
      },
      async createSession() {
        return "x";
      },
      async deleteSession() {},
    };
    const store = new SessionsStore({ client, workdir: "/w", scheduler });
    const setup = await testRender(<Sessions store={store} />, { width: 40, height: 3 });
    try {
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("нет");
      await store.refresh();
      act(() => scheduler.flush());
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Сегодня: раз | Ранее: два");
    } finally {
      act(() => setup.renderer.destroy());
      store.dispose();
    }
  });
});
