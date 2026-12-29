/** @jsxImportSource react */
import { afterEach, expect, mock, test } from "bun:test";
import type { LunaClient, WireDecision } from "@luna/client";
import type { ApprovalRequest } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { Feed, type FeedProps } from "../../src/renderer/src/components/Feed.tsx";
import { wireDecision } from "../../src/renderer/src/state/session.ts";
import { SessionCache, sessionKey } from "../../src/renderer/src/state/session-cache.ts";
import { Chat } from "../../src/renderer/src/views/Chat.tsx";
import { withDom } from "./setup.ts";

withDom();

function typeAnswer(field: HTMLElement, value: string) {
  // React загружается раньше happy-dom и замечает изменение по keyup.
  field.focus();
  fireEvent.change(field, { target: { value } });
  fireEvent.keyUp(field, { key: "Unidentified" });
}

const request: ApprovalRequest = {
  name: "ask_user",
  call_id: "q",
  args: { question: "Куда отправить?", options: ["В чат", "На почту"] },
  description: "",
  suggested_rule: "execute(*)",
};
const edit = (...answers: string[]) => ({ type: "edit" as const, args: { answers } });
const feed = (props: Partial<FeedProps>) => (
  <Feed
    items={[]}
    approvals={[request]}
    thinking={false}
    offline={false}
    readOnly={false}
    pending={new Set()}
    onDecide={() => {}}
    onLink={() => {}}
    {...props}
  />
);

test("быстрый ответ и пропуск не дают прав даже при наличии правила", () => {
  const onDecide = mock(() => {});
  const ui = render(feed({ onDecide }));
  expect(ui.queryByText(/Разрешить|Всегда|Отклонить|подтверждения/)).toBeNull();
  fireEvent.click(ui.getByText("В чат"));
  expect(onDecide).toHaveBeenCalledWith("q", edit("В чат"));
  fireEvent.click(ui.getByText("Пропустить"));
  expect(onDecide).toHaveBeenCalledWith("q", "reject");
  expect(wireDecision("reject", "", "ask_user")).toEqual({ type: "reject" });
  expect(wireDecision("always", "execute(*)", "ask_user")).toBeNull();
  expect(wireDecision("approve", "", "ask_user")).toBeNull();
  expect(wireDecision(edit("Нет"), "", "execute")).toBeNull();
  expect(wireDecision("always", "execute(*)", "execute")).toEqual({
    type: "approve",
    always: "execute(*)",
  });
});

test("несколько вариантов, снятие выбора и свой ответ без дубликатов", () => {
  const onDecide = mock(() => {});
  const ui = render(
    feed({ onDecide, approvals: [{ ...request, args: { ...request.args, multiple: true } }] }),
  );
  const first = ui.getByRole("button", { name: "В чат" });
  const second = ui.getByRole("button", { name: "На почту" });
  const submit = ui.getByRole("button", { name: "Отправить ответ" });
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.click(first);
  fireEvent.click(second);
  fireEvent.click(first);
  expect(first.getAttribute("aria-pressed")).toBe("false");
  expect(second.getAttribute("aria-pressed")).toBe("true");
  expect(onDecide).not.toHaveBeenCalled();
  const input = ui.getByLabelText("Свой ответ");
  typeAnswer(input, " На почту ");
  fireEvent.click(submit);
  expect(onDecide).toHaveBeenCalledWith("q", edit("На почту"));
  fireEvent.click(first);
  typeAnswer(input, " В архив ");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onDecide).toHaveBeenCalledWith("q", edit("На почту", "В чат", "В архив"));
});

test("без вариантов принимает текст, защищает IME и не переносит черновик в другой вопрос", () => {
  const onDecide = mock(() => {});
  const ui = render(
    feed({ onDecide, approvals: [{ ...request, args: { question: "Как вас зовут?" } }] }),
  );
  const field = ui.getByLabelText("Свой ответ");
  expect(document.activeElement).toBe(field);
  fireEvent.keyDown(field, { key: "Enter" });
  typeAnswer(field, "  Лена  ");
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  fireEvent.keyDown(field, { key: "Enter", repeat: true });
  expect(onDecide).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onDecide).toHaveBeenCalledWith("q", edit("Лена"));
  ui.rerender(feed({ approvals: [{ ...request, call_id: "q2" }] }));
  expect((ui.getByLabelText("Свой ответ") as HTMLTextAreaElement).value).toBe("");
});

test("офлайн, ожидание и чтение блокируют ответы, ошибочный запрос допускает только пропуск", () => {
  const ui = render(feed({ offline: true }));
  for (const props of [{ offline: true }, { locked: true }, { pending: new Set(["q"]) }]) {
    ui.rerender(feed(props));
    for (const el of [...ui.getAllByRole("button"), ui.getByLabelText("Свой ответ")]) {
      expect(el.hasAttribute("disabled")).toBe(true);
    }
  }
  ui.rerender(feed({ readOnly: true }));
  expect(ui.queryByRole("button")).toBeNull();
  ui.rerender(feed({ approvals: [{ ...request, args: { question: " " } }] }));
  expect(ui.getAllByRole("button")).toHaveLength(1);
  expect(ui.getByText("Пропустить")).toBeTruthy();
});

let cache: SessionCache;
afterEach(() => cache?.dispose());

async function chat(
  history: Record<string, unknown>[] = [],
  deliver: () => Promise<void> = async () => {},
) {
  const decide = mock(async (_session: string, _call: string, _decision: WireDecision) =>
    deliver(),
  );
  const cancel = mock(async (_session: string) => true);
  const client = {
    history: async () => history,
    decide,
    cancel,
    async *attach() {},
    async *send() {
      yield { event: "turn_started", turn_id: "t", run_id: "run", index: 0 };
      yield { event: "tool_started", ...request, args_preview: "Куда…", index: 1 };
      yield { event: "approval_needed", value: { action_requests: [request] }, index: 2 };
    },
  } as unknown as LunaClient;
  cache = new SessionCache(client, {
    scheduler: {
      schedule(fn) {
        fn();
        return () => {};
      },
    },
  });
  const renderChat = (sessionId: string, status: "waiting" | "done" | null = null) => (
    <Chat
      key={sessionId}
      client={client}
      sessionId={sessionId}
      workdir="/fake"
      cache={cache}
      readOnly={false}
      status={status}
      noticeRunId={status === "done" ? "run" : undefined}
      openExternal={async () => "opened"}
      composer={() => (
        <textarea className="composer__input" aria-label="Черновик" defaultValue="Позже" />
      )}
    />
  );
  const ui = render(renderChat("s"));
  async function loadedStore(sessionId: string) {
    const opened = cache.peek(sessionKey(sessionId, "/fake"));
    if (!opened) throw new Error("Нет сессии");
    await act(async () => {
      await cache.whenLoaded(opened);
    });
    return opened;
  }
  async function switchTo(sessionId: string, status: "waiting" | "done" | null = null) {
    ui.rerender(renderChat(sessionId, status));
    return loadedStore(sessionId);
  }
  const store = await loadedStore("s");
  function ask() {
    act(() => {
      store.apply({
        event: "tool_started",
        name: "ask_user",
        call_id: "q",
        args_preview: "Куда…",
        args: request.args,
      });
      store.apply({ event: "approval_needed", value: { action_requests: [request] } });
    });
  }
  return { ui, store, decide, cancel, ask, switchTo };
}

test("возврат в чат восстанавливает выбор и текст только своего вопроса", async () => {
  const { ui, store, decide, switchTo } = await chat();
  const multiple = { ...request, args: { ...request.args, multiple: true } };
  const open = (target: typeof store, call_id = request.call_id) =>
    act(() => {
      target.apply({
        event: "approval_needed",
        value: { action_requests: [{ ...multiple, call_id }] },
      });
    });
  open(store);
  fireEvent.click(ui.getByText("В чат"));
  typeAnswer(ui.getByLabelText("Свой ответ"), "  В архив  ");
  const other = await switchTo("other");
  open(other);
  expect(ui.getByDisplayValue("")).toBe(ui.getByLabelText("Свой ответ"));
  expect(ui.getByText("В чат").closest("button")?.getAttribute("aria-pressed")).toBe("false");
  typeAnswer(ui.getByLabelText("Свой ответ"), "Другое");
  await switchTo("s");
  expect((ui.getByLabelText("Свой ответ") as HTMLTextAreaElement).value).toBe("  В архив  ");
  expect(ui.getByText("В чат").closest("button")?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => {
    fireEvent.click(ui.getByLabelText("Отправить ответ"));
  });
  expect(decide).toHaveBeenCalledWith("s", "q", edit("В чат", "В архив"));
  expect(cache.questionDraft(sessionKey("s", "/fake"), "q")).toBeUndefined();
  expect(ui.getByText(/В чат В архив/)).toBeTruthy();
  open(store, "next");
  expect(ui.getByDisplayValue("")).toBe(ui.getByLabelText("Свой ответ"));
  await switchTo("other");
  expect(ui.getByDisplayValue("Другое")).toBeTruthy();
  act(() => other.apply({ event: "cancelled" }));
  expect(cache.questionDraft(sessionKey("other", "/fake"), "q")).toBeUndefined();
});

test("после обрыва SSE на вопросе в ленту попадает и окончание ответа Luna", async () => {
  const history: Record<string, unknown>[] = [];
  const { ui, store, switchTo } = await chat(history);
  await act(async () => {
    await store.send("Уточни");
  });
  await switchTo("s", "waiting");
  expect(ui.getAllByText("Куда отправить?")).toHaveLength(1);
  await act(async () => {
    fireEvent.click(ui.getByText("В чат"));
  });
  history.push(
    {
      role: "tool",
      name: "ask_user",
      ok: true,
      question: request.args.question,
      detail: '{"answers":["В чат"]}',
    },
    { role: "assistant", content: "Отправлено в чат." },
  );
  await switchTo("s", "done");
  expect(ui.getByText("Отправлено в чат.")).toBeTruthy();
  expect(ui.getAllByText("В чат")).toHaveLength(1);
});

test("Стоп после восстановления сообщает об отказе и позволяет повторить без потери ответа", async () => {
  const { ui, store, cancel, decide } = await chat();
  await act(async () => {
    await store.send("Уточни");
  });
  typeAnswer(ui.getByLabelText("Свой ответ"), "Завтра");
  const pending = Promise.withResolvers<boolean>();
  cancel.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(false);
  const stop = ui.getByRole("button", { name: "Стоп" });
  fireEvent.click(stop);
  expect(stop.hasAttribute("disabled")).toBe(true);
  await act(async () => {
    pending.reject(new Error("Нет сети"));
  });
  expect(ui.getByRole("alert").textContent).toContain("Не удалось остановить");
  expect(stop.hasAttribute("disabled")).toBe(false);
  await act(async () => {
    fireEvent.click(stop);
  });
  expect(ui.getByRole("alert").textContent).toContain("Не удалось остановить");
  expect(ui.getByDisplayValue("Завтра")).toBeTruthy();
  await act(async () => {
    fireEvent.click(stop);
  });
  expect(ui.queryByRole("alert")).toBeNull();
  expect(cancel).toHaveBeenCalledTimes(3);
  expect(decide).not.toHaveBeenCalled();
});

test("чат сохраняет обычный черновик, блокирует дубль и показывает ответ при опережающем tool_finished", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { ui, store, decide, ask } = await chat([], () => gate);
  const draft = ui.getByLabelText("Черновик");
  draft.focus();
  ask();
  expect(ui.getAllByText("Куда отправить?")).toHaveLength(1);
  expect(ui.queryByText(/подтверждения|ask_user|Выполняю действие/)).toBeNull();
  const input = ui.getByLabelText("Свой ответ");
  expect(input.closest(".chat__bottom")).toBeTruthy();
  expect(document.activeElement).toBe(input);
  const button = ui.getByText("В чат");
  fireEvent.click(button);
  fireEvent.click(button);
  expect(decide).toHaveBeenCalledTimes(1);
  expect(decide).toHaveBeenCalledWith("s", "q", edit("В чат"));
  expect(ui.getByText("Отправляю…")).toBeTruthy();
  expect(input.hasAttribute("disabled")).toBe(true);
  act(() =>
    store.apply({
      event: "tool_finished",
      call_id: "q",
      name: "ask_user",
      ok: true,
      detail: "Ответ получен",
      duration: 1,
    }),
  );
  await act(async () => {
    release();
    await gate;
  });
  expect(ui.getByText("В чат")).toBeTruthy();
  expect(ui.getByLabelText("Черновик")).toBe(draft);
  expect((draft as HTMLTextAreaElement).value).toBe("Позже");
});

test("сбой сохраняет ввод, Стоп отменяет ход отдельно от пропуска", async () => {
  const { ui, decide, ask, cancel, store } = await chat([], async () => {
    throw new Error("Нет сети");
  });
  ask();
  const field = ui.getByLabelText("Свой ответ");
  typeAnswer(field, "Сохранить");
  await act(async () => {
    fireEvent.keyDown(field, { key: "Enter" });
  });
  expect(decide).toHaveBeenCalledWith("s", "q", edit("Сохранить"));
  expect(ui.getByDisplayValue("Сохранить")).toBe(field);
  expect(field.hasAttribute("disabled")).toBe(false);
  await act(async () => {
    fireEvent.click(ui.getByRole("button", { name: "Стоп" }));
  });
  expect(cancel).toHaveBeenCalledWith("s");
  expect(decide).toHaveBeenCalledTimes(1);
  act(() => store.apply({ event: "cancelled" }));
  expect(ui.queryByLabelText("Свой ответ")).toBeNull();
});

test("история сохраняет уточнения между шагами без JSON и активных кнопок", async () => {
  const tool = { role: "tool", name: "ask_user", ok: true };
  const { ui } = await chat([
    { role: "user", content: "Подготовь отчёт" },
    { role: "assistant", content: "Отчёт готов к отправке." },
    {
      ...tool,
      args_preview: "Куда?",
      detail: JSON.stringify({ answers: ["В архив", "На почту"] }),
    },
    { ...tool, args_preview: "Когда?", detail: '{"skipped":true}' },
    { ...tool, args_preview: "Комментарий?", detail: '{"answers":["обрезано' },
    { role: "assistant", content: "Готово" },
  ]);
  expect(ui.getByText("Отчёт готов к отправке.")).toBeTruthy();
  expect(ui.getByText("Куда?")).toBeTruthy();
  expect(ui.getByText(/В архив На почту/)).toBeTruthy();
  expect(ui.getByText("Вопрос пропущен")).toBeTruthy();
  expect(ui.getByText("Ответ получен")).toBeTruthy();
  expect(ui.queryByText(/ask_user|answers|skipped|Ход работы/)).toBeNull();
  expect(ui.queryByLabelText("Свой ответ")).toBeNull();
});

test("пропуск в чате отправляет только reject и не останавливает ход", async () => {
  const { ui, decide, cancel, ask, store } = await chat();
  ask();
  await store.decide("q", { type: "approve", always: "execute(*)" });
  await store.decide("q", { type: "edit", args: { answers: ["Нет"] }, always: "execute(*)" });
  expect(decide).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(ui.getByText("Пропустить"));
  });
  expect(decide).toHaveBeenCalledTimes(1);
  expect(decide).toHaveBeenCalledWith("s", "q", { type: "reject" });
  expect(cancel).not.toHaveBeenCalled();
  expect(ui.getByText("Вопрос пропущен")).toBeTruthy();
  expect(ui.queryByLabelText("Свой ответ")).toBeNull();
});

test("такой же call_id у обычного подтверждения не превращает его в вопрос", () => {
  const onDecide = mock(() => {});
  const ui = render(
    feed({ onDecide, approvals: [{ ...request, name: "execute", args: { command: "pwd" } }] }),
  );
  expect(ui.queryByLabelText("Свой ответ")).toBeNull();
  fireEvent.click(ui.getByText("Разрешить"));
  expect(onDecide).toHaveBeenCalledWith("q", "approve");
});
