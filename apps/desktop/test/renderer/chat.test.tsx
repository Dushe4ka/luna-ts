/** @jsxImportSource react */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { LunaClient, Submission, WireDecision } from "@luna/client";
import type { TurnEvent } from "@luna/protocol";
import type { Item, Scheduler } from "@luna/react";
import { act, fireEvent, render, renderHook, within } from "@testing-library/react";
import { ruleInWords } from "../../src/renderer/src/components/ApprovalCard.tsx";
import { DiffView, diffLines } from "../../src/renderer/src/components/DiffView.tsx";
import { Markdown } from "../../src/renderer/src/components/Markdown.tsx";
import {
  formatDuration,
  stepsSummary,
  ToolSummary,
} from "../../src/renderer/src/components/ToolSummary.tsx";
import { useOrbChat } from "../../src/renderer/src/orb/useOrbChat.ts";
import type { ProjectsApi, TaskStatus } from "../../src/renderer/src/state/projects.ts";
import type { SessionApi } from "../../src/renderer/src/state/session.ts";
import {
  SessionCache,
  sessionKey,
  useSessionCache,
} from "../../src/renderer/src/state/session-cache.ts";
import { Chat, type ChatProps } from "../../src/renderer/src/views/Chat.tsx";
import { SERVER_INTERRUPTED } from "../../src/shared/server-errors.ts";
import { withDom } from "./setup.ts";

withDom();

const SID = "s-1";
const WORKDIR = "/home/u/Мои проекты/сайт";

/**
 * Уведомления хранилища микрозадачей, без таймера «кадра»: как настоящий «кадр», уведомление
 * приходит после всех синхронных правок состояния.
 */
const microScheduler: Scheduler = {
  schedule(fn) {
    let live = true;
    queueMicrotask(() => {
      if (live) fn();
    });
    return () => {
      live = false;
    };
  },
};

/** Поток событий, который наполняет тест; `close` заканчивает его. */
function channel() {
  const queue: TurnEvent[] = [];
  let closed = false;
  let wake: (() => void) | null = null;
  const poke = () => {
    wake?.();
    wake = null;
  };
  return {
    push(event: TurnEvent) {
      queue.push(event);
      poke();
    },
    close() {
      closed = true;
      poke();
    },
    async *iterate(signal?: AbortSignal): AsyncGenerator<TurnEvent> {
      while (!signal?.aborted) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (closed) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  };
}

interface FakeOptions {
  history?: Record<string, unknown>[];
  submission?: Submission;
  /** Сколько первых `decide` падает. */
  failDecides?: number;
}

function fakeClient(opts: FakeOptions = {}) {
  const history = opts.history ?? [];
  let failDecides = opts.failDecides ?? 0;
  const turns = new Map<string, ReturnType<typeof channel>>();
  const turnOf = (id: string) => {
    let ch = turns.get(id);
    if (ch === undefined) {
      ch = channel();
      turns.set(id, ch);
    }
    return ch;
  };
  const watch = channel();
  const calls = {
    decide: [] as [string, string, WireDecision][],
    send: [] as string[],
    history: 0,
    /** Сигналы потоков хода по задачам: закрытое хранилище обрывает свой. */
    signals: new Map<string, AbortSignal>(),
  };
  /** Ответ `history` можно придержать (переподключение). */
  let gate: Promise<void> | null = null;
  const client = {
    history: async () => {
      calls.history += 1;
      if (gate !== null) await gate;
      return history;
    },
    send: (id: string, text: string, o: { signal?: AbortSignal }) => {
      calls.send.push(text);
      if (o.signal) calls.signals.set(id, o.signal);
      return turnOf(id).iterate(o.signal);
    },
    getSubmission: async () => opts.submission,
    attach: (_id: string, o: { signal?: AbortSignal }) => watch.iterate(o.signal),
    decide: async (id: string, callId: string, decision: WireDecision) => {
      calls.decide.push([id, callId, decision]);
      if (failDecides > 0) {
        failDecides -= 1;
        throw new Error("сбой сети");
      }
    },
    cancel: async () => {},
    runCommand: async () => ({}),
  } as unknown as LunaClient;
  const hold = () => {
    let release = () => {};
    gate = new Promise<void>((r) => {
      release = () => {
        gate = null;
        r();
      };
    });
    return () => release();
  };
  return { client, calls, turn: turnOf(SID), turnOf, watch, hold };
}

/** Дать промисам и потокам дойти до конца внутри act. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

interface MountOptions extends FakeOptions {
  noticeRunId?: string;
  interrupted?: boolean;
  hasChangesTab?: boolean;
  documents?: ChatProps["documents"];
  readOnly?: boolean;
  status?: TaskStatus | null;
  /** Свои серверы модели и «Проверить подключение» (как в App). */
  customProviders?: ReadonlySet<string>;
  onCheckConnection?: () => void;
  /** Мост «есть ли файл» (как в App). */
  fileExists?: (workdir: string, path: string) => Promise<boolean | null>;
}

interface HarnessProps {
  queueRevision?: number;
  noticeRunId?: string | undefined;
  interrupted: boolean;
  hasChangesTab: boolean;
  documents?: ChatProps["documents"];
  client: LunaClient | null;
  sessionId: string;
  status: TaskStatus | null;
  readOnly: boolean;
  openExternal: (url: string) => Promise<"opened" | "copied">;
  onSession: (s: SessionApi) => void;
  onCache?: (c: SessionCache | null) => void;
  customProviders?: ReadonlySet<string> | undefined;
  onCheckConnection?: (() => void) | undefined;
  fileExists?: ((workdir: string, path: string) => Promise<boolean | null>) | undefined;
}

/** Как App: кэш лент на время жизни клиента, лента — со своим ключом на задачу. */
function Harness({
  queueRevision,
  noticeRunId,
  interrupted,
  hasChangesTab,
  documents,
  client,
  sessionId,
  status,
  readOnly,
  openExternal,
  onSession,
  onCache,
  customProviders,
  onCheckConnection,
  fileExists,
}: HarnessProps) {
  const cache = useSessionCache(client, microScheduler);
  onCache?.(cache);
  return (
    <Chat
      {...(documents ? { documents } : {})}
      key={sessionId}
      client={client}
      sessionId={sessionId}
      workdir={WORKDIR}
      queueRevision={queueRevision}
      noticeRunId={noticeRunId}
      readOnly={readOnly}
      status={status}
      interrupted={interrupted}
      hasChangesTab={hasChangesTab}
      cache={cache}
      openExternal={openExternal}
      composer={(s) => {
        onSession(s);
        return <span data-testid="composer-slot" />;
      }}
      {...(customProviders !== undefined ? { customProviders } : {})}
      {...(onCheckConnection !== undefined ? { onCheckConnection } : {})}
      {...(fileExists !== undefined ? { fileExists } : {})}
    />
  );
}

async function mount(opts: MountOptions = {}) {
  const fake = fakeClient(opts);
  const links: string[] = [];
  const openExternal = async (url: string) => {
    links.push(url);
    return "opened" as const;
  };
  let session: SessionApi | null = null;
  let cache: SessionCache | null = null;
  const state = {
    client: fake.client as LunaClient | null,
    sessionId: SID,
    status: opts.status ?? null,
    queueRevision: 0,
    noticeRunId: opts.noticeRunId,
    interrupted: opts.interrupted ?? false,
  };
  const ui = () => (
    <Harness
      documents={opts.documents}
      client={state.client}
      sessionId={state.sessionId}
      status={state.status}
      queueRevision={state.queueRevision}
      noticeRunId={state.noticeRunId}
      interrupted={state.interrupted}
      hasChangesTab={opts.hasChangesTab ?? false}
      readOnly={opts.readOnly ?? false}
      openExternal={openExternal}
      onSession={(s) => {
        session = s;
      }}
      onCache={(c) => {
        cache = c;
      }}
      customProviders={opts.customProviders}
      onCheckConnection={opts.onCheckConnection}
      fileExists={opts.fileExists}
    />
  );
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(ui());
  });
  await settle();
  if (view === undefined) throw new Error("render не выполнился");
  const rendered = view;
  const update = async (patch: Partial<typeof state>) => {
    Object.assign(state, patch);
    await act(async () => {
      rendered.rerender(ui());
    });
    await settle();
  };
  return {
    view: rendered,
    ...fake,
    links,
    session: () => {
      if (session === null) throw new Error("нет сессии");
      return session;
    },
    cache: () => cache,
    update,
    rerender: (client: LunaClient | null, status?: TaskStatus | null) =>
      update(status === undefined ? { client } : { client, status }),
  };
}

const EDIT_REQUEST = {
  call_id: "c-edit",
  name: "edit_file",
  args: { file_path: "src/app.ts", old_string: "a\nb\nc", new_string: "a\nB\nc" },
  description: "",
  suggested_rule: "edit_file(src/**)",
};

describe("лента", () => {
  test("история: пользователь справа, Luna слева, Markdown в ответе", async () => {
    const { view } = await mount({
      history: [
        { role: "user", content: "Привет" },
        { role: "assistant", content: "**Жирно** и `код`" },
      ],
    });
    const user = view.getByText("Привет").closest(".msg");
    expect(user?.classList.contains("msg--user")).toBe(true);
    const strong = view.getByText("Жирно");
    expect(strong.tagName).toBe("STRONG");
    expect(strong.closest(".msg")?.classList.contains("msg--luna")).toBe(true);
    expect(view.getByText("код").tagName).toBe("CODE");
    expect(view.getByTestId("composer-slot")).toBeTruthy();
  });

  test("сырой HTML в ответе выводится текстом и не исполняется", async () => {
    const { view } = await mount({
      history: [{ role: "assistant", content: "смотри <img src=x onerror=alert(1)> тут" }],
    });
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  test("картинка по ссылке не грузится: вместо неё ссылка", async () => {
    const { view, links } = await mount({
      history: [{ role: "assistant", content: "![схема](https://example.com/a.png)" }],
    });
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector("link")).toBeNull();
    const link = view.getByRole("link", { name: /схема/ });
    await act(async () => {
      fireEvent.click(link);
    });
    expect(links).toEqual(["https://example.com/a.png"]);
  });

  test("ссылка открывается через openExternal, окно никуда не переходит", async () => {
    const { view, links } = await mount({
      history: [{ role: "assistant", content: "См. [доки](https://example.com/docs)" }],
    });
    const link = view.getByRole("link", { name: "доки" });
    let proceeded = true;
    await act(async () => {
      // false — обработчик отменил переход
      proceeded = fireEvent.click(link);
    });
    expect(links).toEqual(["https://example.com/docs"]);
    expect(proceeded).toBe(false);
  });

  test("ответ стримится; пока нет текста — одна строка состояния", async () => {
    const { view, turn, session } = await mount();
    await act(async () => {
      void session().send("сделай");
    });
    await settle();
    expect(view.getByText("сделай").closest(".msg--user")).toBeTruthy();
    expect(view.getByRole("status", { name: "Luna думает" })).toBeTruthy();
    turn.push({ event: "text_delta", text: "Готово: " });
    await settle();
    expect(view.queryByRole("status", { name: "Luna думает" })).toBeNull();
    turn.push({ event: "text_delta", text: "**всё**" });
    await settle();
    expect(view.getByText("всё").tagName).toBe("STRONG");
    turn.close();
    await settle();
  });

  test("ошибка хода — пузырь ошибки", async () => {
    const { view, turn, session } = await mount();
    await act(async () => {
      void session().send("сделай");
    });
    turn.push({ event: "error", message: "Модель недоступна", kind: "provider" });
    turn.close();
    await settle();
    const bubble = view.getByText("Модель недоступна").closest(".msg");
    expect(bubble?.classList.contains("msg--error")).toBe(true);
    expect(view.queryByRole("status", { name: "Luna думает" })).toBeNull();
  });

  test("очередь и отмена не выглядят ошибкой или готовым ответом", async () => {
    const { view, turn, session, update } = await mount({ status: "queued" });
    expect(view.getByText(/в очереди к модели/i)).toBeTruthy();
    expect(view.queryByRole("status", { name: "Luna думает" })).toBeNull();
    await update({ status: "idle" });
    await act(async () => {
      void session().send("сделай");
    });
    turn.push({ event: "cancelled" });
    turn.close();
    await settle();
    expect(view.getByText(/отменён/i)).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/готово|в очереди|повторить/i);
    expect(view.container.querySelector(".msg--error")).toBeNull();
  });

  test("после отметки о просмотре перезапуск виден до нового хода, повтор не предлагается", async () => {
    const { view, calls, update } = await mount({
      status: "error",
      interrupted: true,
      hasChangesTab: true,
      history: [{ role: "user", content: "запиши файл" }],
    });
    await update({ status: "idle", interrupted: false });
    await update({ sessionId: "s-neighbor" });
    expect(view.container.textContent).not.toContain("могла сохраниться");
    await update({ sessionId: SID });
    expect(view.container.textContent).toContain("могла сохраниться");
    expect(view.container.textContent).toContain("проверьте файлы во вкладке «Изменения»");
    expect(view.queryByText("Повторить")).toBeNull();
    expect(calls.send).toHaveLength(0);
    await update({ status: "running" });
    await update({ sessionId: "s-neighbor", status: "idle" });
    await update({ sessionId: SID });
    expect(view.container.textContent).not.toContain("могла сохраниться");
  });

  test("старый занятый снимок при переподключении не стирает предупреждение", async () => {
    const { view, session, update } = await mount();
    await act(async () => {
      void session().send("запиши файл");
    });
    await update({ client: null });
    const next = fakeClient();
    const release = next.hold();
    await update({ client: next.client, status: "error", interrupted: true });
    await update({ status: "idle", interrupted: false });
    release();
    await settle();
    expect(view.container.textContent).toContain("могла сохраниться");
    expect(view.container.textContent).not.toContain("Изменения»");
    expect(next.calls.send).toHaveLength(0);
  });

  test("в личном чате после обрыва нет ссылки на вкладку или предложения повторить действие", async () => {
    for (const text of [SERVER_INTERRUPTED, "Связь с сервером Luna прервалась: MARKER"]) {
      const { view } = await mount({
        history: [
          { role: "user", content: "запиши файл" },
          { role: "notice", level: "error", text },
        ],
      });
      expect(view.container.textContent).toContain("проверьте файлы");
      expect(view.container.innerHTML).not.toMatch(/MARKER|Изменения»|Повторить|готово/);
      view.unmount();
    }
  });

  test("ошибка в ленте и подробностях не содержит тело ответа", async () => {
    const message = "work: HTTP 400: MARKER\nhttps://user:pass@internal.test/v1?key=QUERY";
    const { view } = await mount({
      history: [{ role: "notice", level: "error", text: message }],
    });
    expect(view.container.querySelector("details")?.textContent).toContain("HTTP 400");
    expect(view.container.innerHTML).not.toMatch(/MARKER|QUERY|internal\.test/);
  });

  test("история фоновой задачи скрывает ошибку, сохраняя успешный результат", async () => {
    const { view } = await mount({
      history: [
        {
          role: "user",
          content:
            "[background task bg-a1b2c3 · researcher: проверка\nфайла · failed]\nsubagent researcher failed: fake: HTTP 400: MARKER https://internal.test?token=QUERY\n\n(the subagent gave no answer)",
        },
        {
          role: "user",
          content: "[background task bg-d4e5f6 · researcher: поиск · done]\nНайдено три файла",
        },
      ],
    });
    expect(view.container.innerHTML).not.toMatch(/MARKER|internal\.test|QUERY/);
    expect(view.container.textContent).toContain("Фоновая задача");
    expect(view.container.textContent).toContain("Найдено три файла");
  });

  test("сбой сжатия скрывает ответ сервера, обычное предупреждение остаётся", async () => {
    const { view } = await mount({
      history: [
        {
          role: "notice",
          level: "warn",
          text: "compaction failed: HTTP 400: MARKER https://internal.test?token=QUERY",
        },
        { role: "notice", level: "warn", text: "Дождитесь окончания ответа." },
      ],
    });
    expect(view.container.innerHTML).not.toMatch(/MARKER|internal\.test|QUERY/);
    expect(view.container.textContent).toContain("сжать историю");
    expect(view.getByText("Дождитесь окончания ответа.")).toBeTruthy();
  });

  test("сбой подготовки вложения не предлагает повторить предыдущую команду", async () => {
    const { view, turn, session, calls } = await mount({
      history: [
        { role: "user", content: "создай копию A" },
        { role: "assistant", content: "Готово" },
      ],
      submission: { status: "interrupted" },
    });
    turn.push({
      event: "error",
      kind: "error",
      message: "Не удалось подготовить ход: ConfigError",
    });
    turn.close();
    await act(async () => {
      await session().send("проанализируй B", {
        clientMessageId: crypto.randomUUID(),
        materialIds: ["b"],
      });
    });
    expect(view.queryByText("проанализируй B")).toBeNull();
    expect(view.getByText(/Не удалось подготовить ход/)).toBeTruthy();
    expect(view.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(calls.send).toEqual(["проанализируй B"]);
  });

  test("если ход не начат, остаются причина и ручной повтор", async () => {
    const { view, turn, session } = await mount();
    await act(async () => {
      void session().send("сделай");
    });
    turn.push({
      event: "error",
      kind: "error",
      message: "Не удалось подготовить ход: ConfigError: MARKER",
    });
    turn.close();
    await settle();
    expect(view.container.textContent).toContain("Не удалось подготовить ход");
    expect(view.container.textContent).not.toContain("MARKER");
    expect(view.getByRole("button", { name: "Повторить" })).toBeTruthy();
  });

  test.each(["error", "cancelled"] as const)(
    "сфера не выдаёт %s после начала ответа за успех",
    async (event) => {
      const { client, turn } = fakeClient({ submission: { status: "accepted" } });
      client.createSession = async () => SID;
      const sessions = new SessionCache(client, { scheduler: microScheduler });
      const projects = {
        selected: WORKDIR,
        selectedItem: { key: WORKDIR, kind: "project", workdir: WORKDIR, exists: true },
        sessions: {},
        tasks: [],
      } as unknown as ProjectsApi;
      const { result, unmount } = renderHook(() => useOrbChat({ client, sessions, projects }));
      try {
        turn.push({ event: "text_delta", text: "Начало" });
        if (event === "error")
          turn.push({ event, message: "work: HTTP 500: MARKER", kind: "provider" });
        else turn.push({ event });
        turn.close();
        await act(async () => {
          await result.current.send("запрос", []);
        });
        await settle();
        expect(result.current.status).toBe(event === "error" ? "error" : "idle");
        if (event === "cancelled") expect(result.current.answer).toContain("отменён");
        expect(result.current.answer).not.toContain("MARKER");
      } finally {
        unmount();
        sessions.dispose();
      }
    },
  );

  test("HTTP 400: в подробностях только код, «Повторить» шлёт ещё раз", async () => {
    const { view, turn, session, calls } = await mount();
    await act(async () => {
      void session().send("сделай");
    });
    const message = "MARKER: HTTP 400: модель не загружена на сервере";
    turn.push({ event: "error", message, kind: "provider" });
    turn.close();
    await settle();
    const bubble = view.getByText(/Сервер модели отклонил запрос/).closest(".msg") as HTMLElement;
    expect(bubble.classList.contains("msg--error")).toBe(true);
    const details = bubble.querySelector("details") as HTMLElement;
    expect(within(details).getByText("Подробнее")).toBeTruthy();
    expect(within(details).getByText("HTTP 400")).toBeTruthy();
    expect(bubble.innerHTML).not.toContain("MARKER");
    await act(async () => {
      fireEvent.click(within(bubble).getByRole("button", { name: "Повторить" }));
    });
    await settle();
    expect(calls.send).toEqual(["сделай", "сделай"]);
  });

  test("свой сервер модели недоступен — подсказка и «Проверить подключение»", async () => {
    const opened: string[] = [];
    const { view, turn, session } = await mount({
      customProviders: new Set(["work"]),
      onCheckConnection: () => opened.push("model"),
    });
    await act(async () => {
      void session().send("сделай");
    });
    const message = "network problem talking to work: MARKER https://internal.test/?token=QUERY";
    turn.push({ event: "error", message, kind: "network" });
    turn.close();
    await settle();
    const bubble = view.getByText("Свой сервер модели недоступен").closest(".msg") as HTMLElement;
    expect(bubble.innerHTML).not.toMatch(/MARKER|QUERY|internal\.test/);
    expect(within(bubble).getByText("Свой сервер модели недоступен")).toBeTruthy();
    expect(within(bubble).getByText("Проверьте адрес в Настройки → Модель и сервер.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(bubble).getByRole("button", { name: "Проверить подключение" }));
    });
    expect(opened).toEqual(["model"]);
  });

  test("сетевая ошибка облачного провайдера — без подсказки про свой сервер", async () => {
    const { view, turn, session } = await mount({ customProviders: new Set(["work"]) });
    await act(async () => {
      void session().send("сделай");
    });
    turn.push({
      event: "error",
      message: "network problem talking to openai: network error: x",
      kind: "network",
    });
    turn.close();
    await settle();
    expect(view.queryByText("Свой сервер модели недоступен")).toBeNull();
  });

  test("задача идёт без нашего хода — «думает»; закончилась — история перечитана", async () => {
    const { view, calls, client, rerender } = await mount({ status: "running" });
    expect(view.getByRole("status", { name: "Luna думает" })).toBeTruthy();
    expect(calls.history).toBe(1);
    await rerender(client, "done");
    expect(calls.history).toBe(2);
    expect(view.queryByRole("status", { name: "Luna думает" })).toBeNull();
  });

  for (const early of [true, false]) {
    test(`свой быстрый ответ остаётся в ленте, ранний статус = ${early}`, async () => {
      const { view, calls, session, update, turn } = await mount();
      await act(async () => {
        void session().send("вопрос");
      });
      if (early) await update({ status: "done", noticeRunId: "mine" });
      turn.push({ event: "turn_started", turn_id: "t", run_id: "mine" });
      turn.push({ event: "text_delta", text: "Живой ответ" });
      turn.close();
      await settle();
      const answer = view.getByText("Живой ответ");
      if (!early) await update({ status: "done", noticeRunId: "mine" });
      expect(calls.history).toBe(1);
      expect(view.getByText("Живой ответ")).toBe(answer);
      await update({ status: "done", noticeRunId: "remote" });
      expect(calls.history).toBe(2);
    });
  }

  test("быстрый ход done → done обновляет историю по noticeRunId ровно один раз", async () => {
    const history: Record<string, unknown>[] = [];
    const { view, calls, update } = await mount({ history, status: "done", noticeRunId: "one" });
    await update({ queueRevision: 1 });
    expect(calls.history).toBe(1);
    history.push({ role: "assistant", content: "Быстрый ответ" });
    await update({ noticeRunId: "two" });
    expect(view.getByText("Быстрый ответ")).toBeTruthy();
    await update({ noticeRunId: "two", queueRevision: 2 });
    expect(calls.history).toBe(2);
  });

  test("стык своего хода и серверной очереди без idle обновляет историю один раз в конце", async () => {
    const history: Record<string, unknown>[] = [];
    const { view, session, update, calls, turn } = await mount({ history });
    await act(async () => {
      void session().send("первый");
    });
    await update({ status: "running", queueRevision: 1 });
    turn.close();
    await settle();
    await update({ status: "running", queueRevision: 2 });
    expect(calls.history).toBe(1);
    history.push({ role: "assistant", content: "Ответ из очереди" });
    await update({ status: "done" });
    expect(calls.history).toBe(2);
    expect(view.getByText("Ответ из очереди")).toBeTruthy();
  });

  test("связь потеряна — лента остаётся", async () => {
    const { view, rerender } = await mount({
      history: [{ role: "assistant", content: "Старый ответ" }],
    });
    await rerender(null);
    expect(view.getByText("Старый ответ")).toBeTruthy();
  });
});

describe("шаги инструментов", () => {
  const history = [
    { role: "user", content: "почини" },
    { role: "tool", name: "read_file", args_preview: "a.ts", ok: true, detail: "10 строк" },
    { role: "tool", name: "read_file", args_preview: "b.ts", ok: true, detail: "" },
    { role: "tool", name: "read_file", args_preview: "c.ts", ok: true, detail: "" },
    { role: "tool", name: "edit_file", args_preview: "a.ts", ok: true, detail: "" },
    { role: "tool", name: "write_file", args_preview: "d.ts", ok: true, detail: "" },
    { role: "assistant", content: "Готово" },
  ];

  test("история скрывает сбой субагента и сохраняет полезные результаты шагов", async () => {
    const { view } = await mount({
      history: [
        {
          role: "tool",
          name: "task",
          ok: false,
          detail:
            "subagent worker failed: work: HTTP 400: MARKER https://internal.test?token=QUERY",
        },
        { role: "tool", name: "task", ok: true, detail: "Найдено 3 места" },
        { role: "tool", name: "read_file", ok: false, detail: "Файл не найден" },
      ],
    });
    fireEvent.click(view.getByRole("button", { name: "показать шаги" }));
    const list = view.getByRole("list", { name: "Шаги" });
    expect(list.innerHTML).not.toMatch(/MARKER|internal\.test|QUERY/);
    expect(list.textContent).toContain("Сервер модели отклонил запрос");
    expect(list.textContent).toContain("Найдено 3 места");
    expect(list.textContent).toContain("Файл не найден");
  });

  test("свёрнуты в строку и разворачиваются списком", async () => {
    const { view } = await mount({ history });
    expect(view.queryByText("прочитала 3 файла, изменила 2")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Ход работы · 5 шагов" }));
    const summary = view.getByText("прочитала 3 файла, изменила 2");
    expect(summary.closest(".feed__row")?.getAttribute("data-work-step")).toBe("1–5");
    const toggle = view.getByRole("button", { name: /показать шаги/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByText("b.ts")).toBeNull();
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const list = view.getByRole("list", { name: "Шаги" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(5);
    expect(within(list).getByText("b.ts")).toBeTruthy();
    expect(within(list).getByText("10 строк")).toBeTruthy();
    expect(toggle.textContent).toContain("скрыть шаги");
  });

  test("подпись: склонения, команды, прочее, ошибки", () => {
    const tool = (name: string, status: "ok" | "failed" | "running" = "ok") =>
      ({ kind: "tool", id: name, callId: "", name, preview: "", status, detail: "" }) as Extract<
        Item,
        { kind: "tool" }
      >;
    expect(stepsSummary([tool("read_file")])).toBe("прочитала 1 файл");
    expect(stepsSummary([tool("execute"), tool("execute")])).toBe("выполнила 2 команды");
    expect(stepsSummary([tool("grep"), tool("glob"), tool("ls")])).toBe("искала 3 раза");
    expect(stepsSummary([tool("edit_file", "failed"), tool("mcp_x")])).toBe(
      "изменила 1, ещё 1 шаг · 1 с ошибкой",
    );
    expect(stepsSummary([tool("read_file", "running")])).toBe("читает файл…");
  });

  test("длительность у живых шагов", () => {
    expect(formatDuration(320)).toBe("0,3 с");
    expect(formatDuration(1250)).toBe("1,3 с");
    const item = {
      kind: "tool",
      id: "t1",
      callId: "c1",
      name: "read_file",
      preview: "a.ts",
      status: "ok",
      detail: "",
      startedAt: 1000,
      finishedAt: 1320,
    } as const;
    const view = render(<ToolSummary items={[item]} />);
    fireEvent.click(view.getByRole("button", { name: /показать шаги/ }));
    expect(view.getByText("0,3 с")).toBeTruthy();
  });
});

describe("подтверждение", () => {
  async function withApproval(opts: MountOptions = {}) {
    const mounted = await mount(opts);
    mounted.watch.push({
      event: "approval_needed",
      value: { action_requests: [EDIT_REQUEST] },
    } as TurnEvent);
    await settle();
    return mounted;
  }

  test("карточка: фокус на «Отклонить», «Разрешить» → decide approve", async () => {
    const { view, calls } = await withApproval();
    const card = view.getByRole("group", { name: /Luna хочет изменить файл/ });
    const reject = within(card).getByRole("button", { name: "Отклонить" });
    expect(document.activeElement).toBe(reject);
    expect(within(card).getByRole("button", { name: "Всегда для папки" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Разрешить" }));
    });
    await settle();
    expect(calls.decide).toEqual([[SID, "c-edit", { type: "approve" }]]);
    expect(view.queryByRole("group", { name: /Luna хочет/ })).toBeNull();
  });

  test("«Всегда для папки» шлёт правило, «Отклонить» — reject", async () => {
    const first = await withApproval();
    await act(async () => {
      fireEvent.click(first.view.getByRole("button", { name: "Всегда для папки" }));
    });
    await settle();
    expect(first.calls.decide).toEqual([
      [SID, "c-edit", { type: "approve", always: "edit_file(src/**)" }],
    ]);
    first.view.unmount();
    const second = await withApproval();
    await act(async () => {
      fireEvent.click(second.view.getByRole("button", { name: "Отклонить" }));
    });
    await settle();
    expect(second.calls.decide).toEqual([[SID, "c-edit", { type: "reject" }]]);
  });

  test("правка показана diff-ом", async () => {
    const { view } = await withApproval();
    const diff = view.container.querySelector(".diff");
    expect(diff).not.toBeNull();
    expect(diff?.querySelector(".diff__line--add")?.textContent).toContain("B");
    expect(diff?.querySelector(".diff__line--del")?.textContent).toContain("b");
  });

  test("связь потеряна — кнопки недоступны", async () => {
    const { view, rerender } = await withApproval();
    await rerender(null);
    const allow = view.getByRole("button", { name: "Разрешить" }) as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
  });

  test("только чтение — без кнопок решения", async () => {
    const { view } = await withApproval({ readOnly: true });
    expect(view.queryByRole("button", { name: "Разрешить" })).toBeNull();
  });
});

describe("diff и Markdown", () => {
  test("построчный diff: контекст, удалено, добавлено", () => {
    expect(diffLines("a\nb\nc", "a\nB\nc").map((l) => [l.kind, l.text])).toEqual([
      ["ctx", "a"],
      ["del", "b"],
      ["add", "B"],
      ["ctx", "c"],
    ]);
    expect(diffLines("", "x\ny").map((l) => l.kind)).toEqual(["add", "add"]);
  });

  test("DiffView: счётчики и роли строк", () => {
    const view = render(<DiffView path="a.ts" lines={diffLines("a\nb", "a\nc\nd")} />);
    expect(view.getByText("+2")).toBeTruthy();
    expect(view.getByText("−1")).toBeTruthy();
    expect(view.container.querySelectorAll(".diff__line--add")).toHaveLength(2);
  });

  test("ссылка javascript: не становится ссылкой", () => {
    const view = render(<Markdown text="[x](javascript:alert(1))" onLink={() => {}} />);
    expect(view.queryByRole("link")).toBeNull();
    expect(view.getByText("x")).toBeTruthy();
  });

  describe("копирование блоков кода", () => {
    let original: PropertyDescriptor | undefined;

    beforeEach(() => {
      original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    });

    afterEach(() => {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    });

    function clipboardWith(writeText: (text: string) => Promise<void>): void {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
    }

    test("кнопка копирует код без Markdown-ограждений и подтверждает успех", async () => {
      const writes: string[] = [];
      clipboardWith(async (text) => {
        writes.push(text);
      });
      const view = render(
        <Markdown
          text={"```ts\nconst answer = 42;\nconsole.log(answer);\n```"}
          onLink={() => {}}
        />,
      );

      const copy = view.getByRole("button", { name: "Копировать" });
      expect(copy.querySelector("span")?.classList.contains("visually-hidden")).toBe(true);
      fireEvent.click(copy);

      expect(await view.findByRole("button", { name: "Скопировано" })).toBeTruthy();
      expect(writes).toEqual(["const answer = 42;\nconsole.log(answer);"]);
    });

    test("у каждого блока своё состояние, копируется выбранный блок", async () => {
      const writes: string[] = [];
      clipboardWith(async (text) => {
        writes.push(text);
      });
      const view = render(
        <Markdown text={"```\nfirst\n```\n\n```\nsecond\n```"} onLink={() => {}} />,
      );
      const buttons = view.getAllByRole("button", { name: "Копировать" });
      const [first, second] = buttons;
      if (!first || !second) throw new Error("ожидались две кнопки копирования");

      fireEvent.click(second);

      expect(await view.findByRole("button", { name: "Скопировано" })).toBeTruthy();
      expect(writes).toEqual(["second"]);
      expect(first.textContent).toBe("Копировать");
    });

    test("у inline-кода кнопки нет", () => {
      const view = render(<Markdown text="Просто `код` в строке" onLink={() => {}} />);
      expect(view.queryByRole("button")).toBeNull();
    });

    test("ошибка буфера обмена видна на кнопке", async () => {
      clipboardWith(() => Promise.reject(new Error("denied")));
      const view = render(<Markdown text={"```\nconst x = 1;\n```"} onLink={() => {}} />);

      fireEvent.click(view.getByRole("button", { name: "Копировать" }));

      expect(await view.findByRole("button", { name: "Не удалось" })).toBeTruthy();
    });
  });
});

describe("кэш лент", () => {
  test("ушли с задачи посреди хода и вернулись — ответ дописывается в то же хранилище", async () => {
    const m = await mount();
    await act(async () => {
      void m.session().send("сделай");
    });
    m.turn.push({ event: "text_delta", text: "Первая часть. " });
    await settle();
    await m.update({ sessionId: "s-2" });
    expect(m.view.container.textContent).not.toContain("Первая часть");
    m.turn.push({ event: "text_delta", text: "Вторая часть." });
    await settle();
    expect(m.calls.signals.get(SID)?.aborted).toBe(false);
    await m.update({ sessionId: SID });
    expect(m.view.container.textContent).toContain("Первая часть. Вторая часть.");
    m.turn.push({ event: "text_delta", text: " Третья." });
    await settle();
    expect(m.view.container.textContent).toContain("Вторая часть. Третья.");
    m.turn.close();
    await settle();
  });

  test("не больше трёх живых потоков: вытесняется давно не открытая идущая задача", async () => {
    const fake = fakeClient();
    const cache = new SessionCache(fake.client, { scheduler: microScheduler });
    for (const id of ["a", "b", "c"]) {
      const store = cache.open(id, WORKDIR, false);
      await settle();
      void store.send("x");
      await settle();
      cache.leave(id, WORKDIR);
    }
    cache.open("d", WORKDIR, false);
    await settle();
    expect(cache.has(sessionKey("a", WORKDIR))).toBe(false);
    expect(fake.calls.signals.get("a")?.aborted).toBe(true);
    expect(cache.has(sessionKey("b", WORKDIR))).toBe(true);
    expect(fake.calls.signals.get("b")?.aborted).toBe(false);
    cache.dispose();
    expect(fake.calls.signals.get("b")?.aborted).toBe(true);
    expect(fake.calls.signals.get("c")?.aborted).toBe(true);
  });

  test("сверх лимита хранилищ первыми уходят простаивающие", async () => {
    const fake = fakeClient();
    const cache = new SessionCache(fake.client, { scheduler: microScheduler, maxStores: 2 });
    const busy = cache.open("a", WORKDIR, false);
    await settle();
    void busy.send("x");
    await settle();
    cache.leave("a", WORKDIR);
    cache.open("b", WORKDIR, false);
    await settle();
    cache.leave("b", WORKDIR);
    cache.open("c", WORKDIR, false);
    await settle();
    expect(cache.has(sessionKey("a", WORKDIR))).toBe(true);
    expect(cache.has(sessionKey("b", WORKDIR))).toBe(false);
    expect(cache.size).toBe(2);
    cache.dispose();
  });

  test("смена клиента и размонтирование закрывают хранилища", async () => {
    const m = await mount();
    await act(async () => {
      void m.session().send("сделай");
    });
    await settle();
    const first = m.calls.signals.get(SID);
    expect(first?.aborted).toBe(false);
    const other = fakeClient();
    await m.update({ client: other.client });
    expect(first?.aborted).toBe(true);
    await act(async () => {
      void m.session().send("ещё");
    });
    await settle();
    const second = other.calls.signals.get(SID);
    expect(second?.aborted).toBe(false);
    m.view.unmount();
    expect(second?.aborted).toBe(true);
  });

  test("свой ход не перечитывает историю, запуск другого клиента — перечитывает", async () => {
    const m = await mount({ status: "idle" });
    expect(m.calls.history).toBe(1);
    await act(async () => {
      void m.session().send("сделай");
    });
    await m.update({ status: "running" });
    m.turn.push({ event: "text_delta", text: "Готово" });
    m.turn.close();
    await settle();
    await m.update({ status: "done" });
    expect(m.calls.history).toBe(1);
    await m.update({ status: "running" });
    await m.update({ status: "done" });
    expect(m.calls.history).toBe(2);
  });
});

describe("подтверждение: решения", () => {
  async function asked(request: Record<string, unknown>, opts: MountOptions = {}) {
    const m = await mount(opts);
    m.watch.push({ event: "approval_needed", value: { action_requests: [request] } } as TurnEvent);
    await settle();
    return m;
  }

  test("двойной щелчок шлёт одно решение", async () => {
    const { view, calls } = await asked(EDIT_REQUEST);
    const allow = view.getByRole("button", { name: "Разрешить" });
    await act(async () => {
      fireEvent.click(allow);
      fireEvent.click(allow);
    });
    await settle();
    expect(calls.decide).toHaveLength(1);
  });

  test("без предложенного правила «Всегда для папки» нет", async () => {
    const { view } = await asked({ ...EDIT_REQUEST, suggested_rule: "" });
    expect(view.queryByRole("button", { name: /Всегда для папки/ })).toBeNull();
    expect(view.queryByText(/Будет сохранено/)).toBeNull();
  });

  test("видно, какие правила сохранит «Всегда для папки»", async () => {
    const { view } = await asked({
      ...EDIT_REQUEST,
      suggested_rules: ["edit_file(src/**)", "write_file(src/**)"],
    });
    expect(view.getByText("Будет сохранено: edit_file(src/**), write_file(src/**)")).toBeTruthy();
    const single = await asked(EDIT_REQUEST);
    expect(single.view.getByText("Будет сохранено: edit_file(src/**)")).toBeTruthy();
  });

  test("правило «Всегда для папки» — словами, само правило — под «Правило»", async () => {
    const { view } = await asked({
      ...EDIT_REQUEST,
      name: "write_file",
      args: { file_path: "notes.md", content: "x" },
      suggested_rule: "write_file:notes.md",
    });
    const always = view.getByRole("button", { name: "Всегда для папки" });
    const words = document.getElementById(always.getAttribute("aria-describedby") ?? "");
    expect(words?.textContent).toBe(
      "«Всегда для папки»: Разрешать запись notes.md в этой папке без вопроса.",
    );
    const raw = view.getByText("Будет сохранено: write_file:notes.md");
    expect(raw.closest("details")).toBeTruthy();
    expect(ruleInWords("execute:npm *")).toBe(
      "Разрешать команду «npm» с любыми аргументами в этой папке без вопроса",
    );
    expect(ruleInWords("edit_file(src/**)")).toBe(
      "Разрешать правки src/** в этой папке без вопроса",
    );
  });

  test("запись: новый файл — «создать», существующий — «перезаписать» и плашка", async () => {
    const asks: [string, string][] = [];
    const write = {
      call_id: "c-write",
      name: "write_file",
      args: { file_path: "notes.md", content: "# Заметки\n- пункт" },
      // описание повторяет путь — не показывается
      description: "notes.md",
      suggested_rule: "write_file:notes.md",
    };
    const fresh = await asked(write, {
      fileExists: async (workdir, path) => {
        asks.push([workdir, path]);
        return false;
      },
    });
    expect(asks).toEqual([[WORKDIR, "notes.md"]]);
    const card = fresh.view.getByRole("group", { name: "Luna хочет создать файл notes.md" });
    expect(within(card).getByText("+2")).toBeTruthy();
    expect(within(card).queryByText("Файл существует и будет заменён целиком")).toBeNull();
    expect(card.querySelector(".approval__desc")).toBeNull();
    fresh.view.unmount();

    const old = await asked(write, { fileExists: async () => true });
    const over = old.view.getByRole("group", { name: "Luna хочет перезаписать файл notes.md" });
    expect(within(over).getByText("Файл существует и будет заменён целиком")).toBeTruthy();
    expect(within(over).queryByText("−0")).toBeNull();
    old.view.unmount();

    const unknown = await asked(write, { fileExists: async () => null });
    expect(
      unknown.view.getByRole("group", { name: "Luna хочет записать файл notes.md" }),
    ).toBeTruthy();
  });

  test("решение не доставлено — карточка остаётся, кнопки снова доступны", async () => {
    const { view, calls } = await asked(EDIT_REQUEST, { failDecides: 1 });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Разрешить" }));
    });
    await settle();
    expect(calls.decide).toHaveLength(1);
    const allow = view.getByRole("button", { name: "Разрешить" }) as HTMLButtonElement;
    expect(allow.disabled).toBe(false);
    expect(view.getByText(/Решение не принято/)).toBeTruthy();
  });

  test("после переподключения карточки старого снимка недоступны до загрузки истории", async () => {
    const m = await asked(EDIT_REQUEST);
    await m.update({ client: null });
    const next = fakeClient();
    const release = next.hold();
    await m.update({ client: next.client });
    const allow = m.view.getByRole("button", { name: "Разрешить" }) as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(allow);
    });
    expect(next.calls.decide).toEqual([]);
    release();
    await settle();
    // свежая история: подтверждение старого клиента больше не показывается
    expect(m.view.queryByRole("button", { name: "Разрешить" })).toBeNull();
  });

  test("фокус вне ленты карточка не забирает", async () => {
    const outside = document.createElement("button");
    outside.textContent = "снаружи";
    document.body.append(outside);
    const m = await mount();
    outside.focus();
    m.watch.push({
      event: "approval_needed",
      value: { action_requests: [EDIT_REQUEST] },
    } as TurnEvent);
    await settle();
    expect(m.view.getByRole("button", { name: "Отклонить" })).toBeTruthy();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});

describe("прокрутка", () => {
  test("за новым текстом — только если пользователь внизу", async () => {
    const m = await mount();
    const feed = m.view.container.querySelector(".feed") as HTMLElement;
    let top = 0;
    Object.defineProperty(feed, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(feed, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(feed, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
      },
    });
    await act(async () => {
      void m.session().send("сделай");
    });
    await settle();
    expect(top).toBe(1000);
    // пользователь прокрутил вверх — лента не дёргается
    top = 100;
    fireEvent.scroll(feed);
    m.turn.push({ event: "text_delta", text: "текст" });
    await settle();
    expect(top).toBe(100);
    // вернулся вниз — снова держимся низа
    top = 790;
    fireEvent.scroll(feed);
    m.turn.push({ event: "text_delta", text: " ещё" });
    await settle();
    expect(top).toBe(1000);
    m.turn.close();
    await settle();
  });
});

test("D2: useSession передаёт подтверждение приёма", async () => {
  const { session, turn, calls } = await mount({ submission: { status: "accepted", turnId: "t" } });
  const clientMessageId = crypto.randomUUID();
  const materialIds = [crypto.randomUUID()];
  await act(async () => {
    const pending = session().send("", { clientMessageId, materialIds });
    turn.push({ event: "turn_started", turn_id: "t" });
    turn.close();
    expect(await pending).toEqual({ status: "accepted", materialIds, turnId: "t" });
  });
  expect(calls.send).toEqual([""]);
});

test("D2: действие закрытой задачи отклоняется после переключения", async () => {
  const { session, update, calls } = await mount();
  const staleSend = session().send;
  await update({ sessionId: "s-neighbor" });
  await act(async () => {
    expect(await staleSend("подпись", { clientMessageId: crypto.randomUUID() })).toEqual({
      status: "rejected",
    });
  });
  expect(calls.send).toEqual([]);
});

describe("Документы основного чата", () => {
  function bridge() {
    const calls: string[] = [];
    const opened: string[][] = [];
    const documents: NonNullable<ChatProps["documents"]> = {
      describeDocuments: async (id, paths) => {
        expect(id).toBe(SID);
        return paths.map((path) => {
          calls.push(path);
          if (path === "missing.pdf") return null;
          return { path: path.replace(/^\/private\/work\//, ""), size: 2048 };
        });
      },
      openDocument: async (id, path, action) => {
        opened.push([id, path, action]);
        return action === "open";
      },
    };
    return { documents, calls, opened };
  }

  test("Автор на полях объединяет шаги, но не соседние ходы или разных агентов", async () => {
    const reviewer = { ref: { scope: "builtin", id: "reviewer" }, name: "Ревьюер" };
    const analyst = { ref: { scope: "builtin", id: "analyst" }, name: "Аналитик" };
    const { view } = await mount({
      history: [
        { role: "assistant", content: "Проверю", author: reviewer },
        { role: "tool", name: "read_file", ok: true, detail: "Готово" },
        { role: "assistant", content: "Готовый ответ", author: reviewer },
        { role: "assistant", content: "Другой профиль", author: analyst },
        { role: "user", content: "А теперь?" },
        { role: "assistant", content: "Ещё ответ", author: analyst },
      ],
    });
    expect(view.queryByText("Проверю")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Ход работы · 2 шага" }));
    const first = view.getByText("Проверю").closest(".feed__reply");
    expect(first?.querySelectorAll(".msg__author")).toHaveLength(1);
    expect(first?.querySelector(".steps")).toBeTruthy();
    expect(first?.textContent).toContain("Готовый ответ");
    expect(first?.textContent).not.toContain("Другой профиль");
    expect(view.getByText("Другой профиль").closest(".feed__reply")).not.toBe(
      view.getByText("Ещё ответ").closest(".feed__reply"),
    );
  });

  test("Смена ведущего сохраняет автора текста, документа и ответа в потоке", async () => {
    const writer = { ref: { scope: "builtin", id: "author" }, name: "Автор", avatar: 0 } as const;
    const analyst = {
      ref: { scope: "builtin", id: "analyst" },
      name: "Аналитик",
      avatar: 5,
    } as const;
    const { documents } = bridge();
    const { view, turn, session } = await mount({
      documents,
      history: [
        { role: "assistant", content: "Старый ответ" },
        { role: "assistant", content: "Письмо", author: writer },
      ],
    });
    const bubble = (text: string) => view.getByText(text).closest(".feed__reply");
    const avatar = (text: string) => bubble(text)?.querySelector("img")?.getAttribute("src");
    const original = avatar("Письмо");
    expect(original).toBeTruthy();
    expect(view.getByText("Старый ответ").closest(".msg--luna")?.textContent).toBe("Старый ответ");
    await act(async () => {
      void session().send("Составь отчёт");
    });
    turn.push({ event: "turn_started", turn_id: "t", author: analyst });
    turn.push({ event: "text_delta", text: "Отчёт" });
    await settle();
    expect(bubble("Отчёт")?.textContent).toContain("Аналитик");
    const current = avatar("Отчёт");
    expect(current).toBeTruthy();
    expect(current).not.toBe(original);
    turn.push({ event: "text_delta", text: " [скачать](итог.pdf)" });
    turn.close();
    await settle();
    const document = view.getByRole("button", { name: "Открыть итог.pdf" });
    const answer = document.closest(".feed__reply");
    expect(answer?.textContent).toContain("Аналитик");
    expect(answer?.querySelector("img")?.getAttribute("src")).toBe(current);
    expect(bubble("Письмо")?.textContent).toContain("Автор");
    expect(avatar("Письмо")).toBe(original);
    expect(view.getByText("Старый ответ").closest(".feed__reply")).toBeNull();
  });

  test("стриминг до конца, карточка один раз и повторные ссылки внутри ответа и в истории", async () => {
    const { documents, opened, calls } = bridge();
    const { view, turn, session, links } = await mount({
      documents,
      history: [
        { role: "user", content: "[не мой](user.pdf)" },
        {
          role: "assistant",
          content: "Готов [отчёт](<Мой отчёт.pdf>). См. [повтор](Мой%20отчёт.pdf).",
        },
      ],
    });
    expect(view.getAllByRole("button", { name: "Открыть Мой отчёт.pdf" })).toHaveLength(1);
    expect(view.getByRole("button", { name: "повтор" })).toBeTruthy();
    expect(calls).toEqual(["Мой отчёт.pdf"]);
    await act(async () => {
      void session().send("ещё");
    });
    turn.push({
      event: "text_delta",
      text: "См. [тут](file:///private/work/Мой%20отчёт.pdf#page=2)",
    });
    await settle();
    expect(calls).toHaveLength(1);
    turn.close();
    await settle();
    expect(view.container.querySelectorAll(".doc-card")).toHaveLength(1);
    expect(view.container.innerHTML).not.toContain("/private/work");
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "тут" }));
      fireEvent.click(view.getByRole("button", { name: "Открыть Мой отчёт.pdf" }));
      fireEvent.click(view.getByRole("button", { name: "Показать в папке Мой отчёт.pdf" }));
    });
    expect(opened).toEqual([
      [SID, "/private/work/Мой отчёт.pdf", "open"],
      [SID, "Мой отчёт.pdf", "open"],
      [SID, "Мой отчёт.pdf", "reveal"],
    ]);
    expect(links).toEqual([]);
    expect(view.getByText(/Не удалось открыть документ/)).toBeTruthy();
  });

  test("список с пробелами и кириллицей, заголовок и раскрытие после трёх", async () => {
    const { documents } = bridge();
    const { view } = await mount({
      documents,
      history: [
        {
          role: "assistant",
          content: [
            "- [раз](Отчёты/Мой отчёт (1).pdf)",
            "- [два](./Смета.xlsx)",
            "- [три](Цены.csv)",
            "- [четыре](Доклад.docx)",
            "- [пять](Слайды.pptx)",
          ].join("\n"),
        },
      ],
    });
    expect(view.getByRole("heading", { name: "Документы · 5" })).toBeTruthy();
    expect(view.getAllByRole("button", { name: /^Открыть / })).toHaveLength(3);
    expect(view.getByText("Мой отчёт (1).pdf")).toBeTruthy();
    expect(view.queryByText("Слайды.pptx")).toBeNull();
    const more = view.getByRole("button", { name: "Показать ещё (2)" });
    fireEvent.click(more);
    expect(view.getByText("Слайды.pptx")).toBeTruthy();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(view.getByRole("button", { name: "Свернуть" }));
    expect(view.queryByText("Слайды.pptx")).toBeNull();
  });

  test("картинки, код, опасные адреса, внешний URL и недоступный документ не дают карточек", async () => {
    const { documents, calls } = bridge();
    const { view, links } = await mount({
      documents,
      history: [
        {
          role: "assistant",
          content: [
            "[сайт](https://example.com/a.pdf) ![фото](photo.pdf) [опасно](a.exe) [запуск](javascript:run.pdf)",
            "[сеть](file://server/a.pdf) [выход](%2e%2e%2fescape.pdf) [битая](%zz.pdf)",
            "`[пример](foo.pdf)` [нет](missing.pdf)",
            "```md\n[код](bar.pdf)\n```",
          ].join("\n\n"),
        },
      ],
    });
    expect(calls).toEqual(["missing.pdf"]);
    expect(view.container.querySelector(".doc-card, img, iframe")).toBeNull();
    await act(async () => {
      fireEvent.click(view.getByRole("link", { name: "сайт" }));
    });
    expect(links).toEqual(["https://example.com/a.pdf"]);
  });

  test("точный documentPath из истории и потока важнее укороченного превью", async () => {
    const { documents, calls, opened } = bridge();
    const old = "Мои документы/Подбор квартир в Орле/Квартиры в Орле.pdf";
    const path = "Мои документы/Подбор квартир в Орле/Смета  ремонта.xlsx";
    const { view, turn, session } = await mount({
      documents,
      history: [
        {
          role: "tool",
          name: "publish_file",
          ok: true,
          document_path: old,
          args_preview: "Мои документы/Подбор…",
        },
        {
          role: "tool",
          name: "write_file",
          ok: true,
          document_path: "run.exe",
          detail: "wrote ложный.txt",
        },
        { role: "assistant", content: "Готово." },
      ],
    });
    expect(calls).toEqual([old]);
    await act(async () => {
      void session().send("Теперь смету");
    });
    turn.push({
      event: "tool_started",
      name: "publish_file",
      args: { path },
      call_id: "pub",
      args_preview: "Мои документы/Подбор…",
    });
    turn.push({
      event: "tool_finished",
      name: "publish_file",
      call_id: "pub",
      ok: true,
      detail: "Смета ремонта.xlsx",
      duration: 0.1,
    });
    turn.push({ event: "text_delta", text: "Смета готова." });
    turn.close();
    await settle();
    expect(view.container.querySelectorAll(".doc-card")).toHaveLength(2);
    expect(calls).toContain(path);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /Открыть Смета/ }));
    });
    expect(opened).toEqual([[SID, path, "open"]]);
  });

  test("результаты записи и публикации без ссылок, без провалов и дублей", async () => {
    const { documents } = bridge();
    const { view } = await mount({
      documents,
      history: [
        { role: "tool", name: "write_file", ok: true, detail: "wrote Папка/Отчёт.md (1 lines)" },
        { role: "tool", name: "publish_file", ok: true, args_preview: "Папка/Отчёт.md" },
        { role: "tool", name: "publish_file", ok: false, args_preview: "не готов.pdf" },
        {
          role: "tool",
          name: "publish_file",
          ok: true,
          args_preview: "/private/work/длинный…",
          detail: "Пропустить.pdf",
        },
        {
          role: "tool",
          name: "publish_file",
          ok: true,
          args_preview: "/private/work/полный длинный путь с пробелами/Итог.pdf",
          detail: "Итог.pdf",
        },
        { role: "assistant", content: "Готово." },
      ],
    });
    expect(view.getByText("Документы · 2")).toBeTruthy();
    expect(view.getByText("Итог.pdf")).toBeTruthy();
    expect(view.getByText("Отчёт.md")).toBeTruthy();
    expect(view.queryByText("не готов.pdf")).toBeNull();
  });
});
