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
  useCommands,
  useLunaSession,
  useSessions,
} from "@luna/react";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";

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

function Sessions({ store }: { store: SessionsStore }) {
  const view = useSessions(store);
  const lines = view.groups.map((g) => `${g.label}: ${g.rows.map((r) => r.title).join(",")}`);
  return <text>{view.loading ? "загрузка" : lines.join(" | ") || "нет"}</text>;
}

describe("хуки @luna/react в OpenTUI", () => {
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
