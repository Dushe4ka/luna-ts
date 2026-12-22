/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { AgentRun, ProfileCatalog } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { CanvasContext, type CanvasContextValue } from "../../src/renderer/src/canvas/context.ts";
import {
  AssignmentActions,
  useAssignmentController,
} from "../../src/renderer/src/components/AssignmentActions.tsx";
import { Composer, type ComposerProps } from "../../src/renderer/src/components/Composer.tsx";
import { withDom } from "./setup.ts";

withDom();

const analyst = {
  ref: { scope: "builtin" as const, id: "analyst" },
  name: "Аналитик",
  key: "builtin-analyst",
  rights: ["read"],
};
const prefix = "@[Аналитик](luna-agent:builtin-analyst) ";

function fixture(assignable: ProfileCatalog["assignable"] = [analyst]) {
  const calls: string[] = [];
  const sent: string[] = [];
  const draft = { text: "" };
  const client = {
    state: async () => ({ model: "test", access: "ask" }),
    commands: async () => [],
    profiles: async (id: string) => {
      calls.push(id);
      return { assignable, cards: [] };
    },
  };
  const props: ComposerProps = {
    client: client as unknown as LunaClient,
    workdir: "/project",
    sessionId: "s",
    textDraft: draft,
    status: null,
    readOnly: false,
    onProfiles: () => {},
    listFiles: async (_, q) => ["analysis.csv"].filter((name) => name.startsWith(q)),
    debounceMs: 0,
    session: {
      live: true,
      view: {
        items: [],
        busy: false,
        approvals: [],
        thought: "",
        usage: null,
        cost: null,
        todos: [],
        error: null,
      },
      cancel: async () => {},
      decide: async () => {},
      send: async (text) => {
        sent.push(text);
        return { status: "accepted", materialIds: [] };
      },
    },
  };
  return { props, client, calls, sent, draft };
}

function controls(ui: ReturnType<typeof render>) {
  const input = () => ui.getByRole("combobox") as HTMLTextAreaElement;
  const type = async (value: string) => {
    await act(async () => {
      input().focus();
      fireEvent.change(input(), { target: { value } });
      fireEvent.keyUp(input(), { key: "Unidentified" });
    });
  };
  const key = async (key: string, init = {}) => {
    await act(async () => {
      fireEvent.keyDown(input(), { key, ...init });
    });
  };
  return { input, type, key };
}

test("Только первое @ запрашивает исполнителей. Выбор, IME, возврат в чат и отправка", async () => {
  const { props, calls, sent, draft } = fixture();
  const ui = render(<Composer {...props} />);
  const { type, key, input } = controls(ui);
  await type("см. @");
  await ui.findByText("analysis.csv");
  expect(calls).toEqual([]);
  await type("@");
  await ui.findByText("Аналитик");
  await ui.findByText("analysis.csv");
  await type("@ана");
  expect(calls).toEqual(["s"]);
  await key("Enter", { keyCode: 229 });
  expect(input().value).toBe("@ана");
  await key("Tab");
  expect(input().value).toBe("");
  expect(sent).toEqual([]);
  await type("Сравни таблицы");
  expect(draft.text).toBe(`${prefix}Сравни таблицы`);
  ui.unmount();
  const again = render(<Composer {...props} />);
  expect(controls(again).input().value).toBe("Сравни таблицы");
  await again.findByText("test");
  await controls(again).key("Enter");
  expect(sent).toEqual([`${prefix}Сравни таблицы`]);
  expect(draft.text).toBe("");
});

test("Имена до 80 символов, отмена и отказ сервера сохраняют текст", async () => {
  const name = `${"Я".repeat(75)}]\n[им`;
  const { props, draft } = fixture([{ ...analyst, name }]);
  props.session.send = async () => ({ status: "rejected" });
  const ui = render(<Composer {...props} />);
  const { type, key, input } = controls(ui);
  await type("@я");
  await key("Enter");
  await type("/проверь");
  await key("Enter");
  expect(draft.text).toBe(
    `@[${name.replace("]", "）").replace("\n", " ")}](luna-agent:builtin-analyst) /проверь`,
  );
  fireEvent.click(ui.getByRole("button", { name: /Убрать исполнителя/ }));
  expect(input().value).toBe("/проверь");
  expect(draft.text).toBe("/проверь");
  expect(document.activeElement).toBe(input());
});

test("Недоступный профиль не выбирается. Файлы и ручной ввод продолжают работать", async () => {
  const { props, sent, client } = fixture([{ ...analyst, issue: "Нет модели" }]);
  const ui = render(<Composer {...props} />);
  const { type, key, input } = controls(ui);
  await type("@");
  await ui.findByText(/Нет модели/);
  await ui.findByText("analysis.csv");
  await key("Enter");
  expect(input().value).toBe("@analysis.csv ");
  client.profiles = async () => {
    throw new Error("offline");
  };
  await type("@a");
  await ui.findByText("analysis.csv");
  await key("Tab");
  expect(input().value).toBe("@analysis.csv ");
  await type("@Аналитик проверь");
  await key("Enter");
  expect(sent).toEqual(["@Аналитик проверь"]);
});

test("Сводка и отключённый клиент не запрашивают каталог", async () => {
  const { props, calls } = fixture();
  const textDraft = { text: "@", literalSummary: true };
  const ui = render(<Composer {...props} textDraft={textDraft} />);
  await controls(ui).type("@а");
  expect(ui.queryByRole("listbox")).toBeNull();
  ui.rerender(<Composer {...props} sessionId="other" client={null} textDraft={{ text: "@" }} />);
  expect(controls(ui).input().disabled).toBe(true);
  expect(calls).toEqual([]);
});

const run: AgentRun = {
  id: "job",
  sessionId: "s",
  parentId: null,
  childId: "child",
  callId: "call",
  name: "Автор",
  dynamic: false,
  background: false,
  status: "done",
  createdAt: 0,
  startedAt: 0,
  endedAt: 1,
  maxSteps: 3,
  steps: 1,
  assignment: {
    name: "Автор",
    key: "project-author",
    goal: "Сверь данные",
    done: "Укажи отличия",
    materials: ["a.csv", "b.csv"],
    rights: [],
    provider: "test",
    model: "test",
    address: "test",
    temporary: "Старая инструкция",
  },
};

function request(kind: "lead" | "reassign", id = "s") {
  let cleared = 0;
  const value = {
    request: () => {},
    pending: { kind, run: { ...run, sessionId: id } },
    clear: () => {
      cleared++;
    },
  };
  return { cleared: () => cleared, value };
}

test("Передача ведения открывает существующий список без применения профиля", async () => {
  const action = request("lead");
  const { props, sent, draft } = fixture();
  draft.text = "набросок";
  const ui = render(
    <AssignmentActions.Provider value={action.value}>
      <Composer {...props} />
    </AssignmentActions.Provider>,
  );
  await ui.findByText("Настроить профили");
  expect(action.cleared()).toBe(1);
  expect(sent).toEqual([]);
  expect(draft.text).toBe("набросок");
});

test("Запрос чужой сессии не открывает список и не изменяет текст", async () => {
  const action = request("reassign", "other");
  const { props, calls, draft } = fixture();
  draft.text = "мой текст";
  const ui = render(
    <AssignmentActions.Provider value={action.value}>
      <Composer {...props} />
    </AssignmentActions.Provider>,
  );
  await ui.findByText("test");
  expect(calls).toEqual([]);
  expect(action.cleared()).toBe(1);
  expect(controls(ui).input().value).toBe("мой текст");
});

for (const cancel of [true, false]) {
  test(`Переназначение и ${cancel ? "отмена" : "отправка"} сохраняют прежний черновик с файлами и холстом`, async () => {
    const action = request("reassign");
    const { props, client, draft, sent } = fixture();
    draft.text = "начатая задача";
    Object.assign(client, {
      listMaterials: async () => ({
        draft: [
          {
            id: "private",
            sessionId: "s",
            kind: "input",
            displayName: "личное.txt",
            mediaType: "text/plain",
            byteSize: 10,
            createdAt: 0,
            status: "ready",
          },
        ],
      }),
    });
    const ids: string[] = [];
    props.session.send = async (value, options) => {
      sent.push(value);
      ids.push(...(options?.materialIds ?? []));
      return { status: "accepted", materialIds: [] };
    };
    let prepared = 0;
    const canvas = {
      sessionId: "s",
      active: { id: "doc", title: "Заметки" },
      prepare: async () => {
        prepared++;
        return "секрет";
      },
    } as unknown as CanvasContextValue;
    const ui = render(
      <AssignmentActions.Provider value={action.value}>
        <CanvasContext.Provider value={canvas}>
          <Composer {...props} />
        </CanvasContext.Provider>
      </AssignmentActions.Provider>,
    );
    await ui.findByText("Аналитик");
    const { input, key } = controls(ui);
    expect(input().value).toBe("начатая задача");
    expect(document.activeElement).toBe(input());
    expect(action.cleared()).toBe(1);
    await key("Enter");
    for (const part of ["Сверь данные", "a.csv", "b.csv", "Укажи отличия"]) {
      expect(input().value).toContain(part);
    }
    expect(input().value).not.toContain("Старая инструкция");
    expect(input().value).not.toContain("начатая задача");
    const task = input().value;
    expect(sent).toEqual([]);
    expect(ui.queryByRole("button", { name: /^Вложения черновика/ })).toBeNull();
    if (cancel) fireEvent.click(ui.getByRole("button", { name: "Вернуть исходный черновик" }));
    else await key("Enter");
    expect(sent).toEqual(cancel ? [] : [prefix + task]);
    expect(ids).toEqual([]);
    expect(prepared).toBe(0);
    expect(input().value).toBe("начатая задача");
    fireEvent.click(ui.getByRole("button", { name: /^Вложения черновика/ }));
    expect(ui.container.querySelector('[data-name="личное.txt"]')).not.toBeNull();
    expect(
      ui.getByRole("button", { name: /Адресовать запрос холсту/ }).getAttribute("aria-pressed"),
    ).toBe("true");
  });
}

function Workshop(props: ComposerProps) {
  const actions = useAssignmentController("s");
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (actions?.pending) button.current?.focus();
  }, [actions]);
  return (
    <AssignmentActions.Provider value={actions}>
      <button type="button" ref={button} onClick={() => actions?.request("reassign", run)}>
        Переназначить
      </button>
      <Composer {...props} />
    </AssignmentActions.Provider>
  );
}

test("После закрытия панели фокус у списка. Esc не затрагивает старую задачу", async () => {
  const { props, draft, sent } = fixture();
  draft.text = "Старый текст";
  const ui = render(<Workshop {...props} />);
  const { key, input } = controls(ui);
  fireEvent.click(ui.getByText("Переназначить"));
  await ui.findByText("Аналитик");
  expect(document.activeElement === input()).toBe(true);
  await key("Escape");
  expect(ui.queryByRole("listbox")).toBeNull();
  expect(input().value).toBe("Старый текст");
  expect(sent).toEqual([]);
});

test("Стрелки пропускают недоступных и позволяют выбрать файл рядом со специалистом", async () => {
  const { props, sent } = fixture([
    analyst,
    { ...analyst, key: "project-b", name: "Б", issue: "Нет доступа" },
  ]);
  const ui = render(<Composer {...props} />);
  const { key, input, type } = controls(ui);
  await type("@");
  await ui.findByText("analysis.csv");
  await key("ArrowDown");
  expect(ui.getByRole("option", { selected: true }).textContent).toBe("analysis.csv");
  await key("ArrowUp");
  expect(ui.getByRole("option", { selected: true }).textContent).toContain("Аналитик");
  await key("ArrowUp");
  await key("Tab");
  expect(input().value).toBe("@analysis.csv ");
  expect(sent).toEqual([]);
});

test("Запоздалый каталог после Esc не открывает список заново", async () => {
  const { props, client, draft } = fixture();
  const delay = Promise.withResolvers<void>();
  const original = client.profiles;
  client.profiles = async (id) => {
    await delay.promise;
    return original(id);
  };
  const ui = render(<Composer {...props} />);
  const { key, type } = controls(ui);
  await type("@ана");
  await key("Enter");
  await key("Escape");
  await act(async () => delay.resolve());
  expect(ui.queryByRole("listbox")).toBeNull();
  expect(draft.text).toBe("@ана");
});

test("Работающий агент не принимает новое поручение, адресат и текст сохраняются", async () => {
  const { props, draft, sent } = fixture();
  props.session.view = { ...props.session.view, busy: true };
  const ui = render(<Composer {...props} />);
  const { type, key } = controls(ui);
  await type("@а");
  await key("Enter");
  await type("Сравни");
  await key("Enter");
  expect(draft.text).toBe(`${prefix}Сравни`);
  expect(sent).toEqual([]);
  expect(ui.getByRole("button", { name: "Стоп" })).toBeTruthy();
});

test("При смене чата правки повтора остаются в своей сессии", async () => {
  const { props, draft, sent } = fixture();
  draft.text = "Моя задача";
  const first = render(<Workshop {...props} />);
  fireEvent.click(first.getByText("Переназначить"));
  await first.findByText("Аналитик");
  await controls(first).key("Tab");
  await controls(first).type("Новый критерий");
  first.unmount();
  const ui = render(<Composer {...props} sessionId="other" textDraft={{ text: "Другой чат" }} />);
  await ui.findByText("test");
  expect(controls(ui).input().value).toBe("Другой чат");
  ui.rerender(<Composer {...props} />);
  await ui.findByText("test");
  expect(controls(ui).input().value).toBe("Новый критерий");
  fireEvent.click(ui.getByRole("button", { name: "Вернуть исходный черновик" }));
  expect(controls(ui).input().value).toBe("Моя задача");
  expect(sent).toEqual([]);
});

test("Сводка остаётся буквальной при запросе из карточки", async () => {
  const { props, calls } = fixture();
  const draft = { text: `${prefix}Текст сводки`, literalSummary: true };
  const ui = render(<Workshop {...props} textDraft={draft} />);
  fireEvent.click(ui.getByText("Переназначить"));
  await ui.findByText("test");
  expect(controls(ui).input().value).toBe(draft.text);
  expect(ui.queryByRole("listbox")).toBeNull();
  expect(calls).toEqual([]);
});

test("Недоступный каталог при переназначении не отправляет текущую задачу", async () => {
  const { props, client, draft, sent } = fixture();
  client.profiles = async () => {
    throw new Error("offline");
  };
  draft.text = "Черновик";
  const ui = render(<Workshop {...props} />);
  fireEvent.click(ui.getByText("Переназначить"));
  await ui.findByText(/Не удалось загрузить исполнителей/);
  const { key, input } = controls(ui);
  await key("Enter");
  await key("Escape");
  expect(input().value).toBe("Черновик");
  expect(sent).toEqual([]);
});

test("Активация варианта кликом сохраняет уже набранный хвост сообщения", async () => {
  const { props, draft, sent } = fixture();
  const ui = render(<Composer {...props} />);
  const { input } = controls(ui);
  await act(async () => {
    input().focus();
    fireEvent.change(input(), {
      target: { value: "@Проверь расчёт", selectionStart: 1, selectionEnd: 1 },
    });
    fireEvent.keyUp(input(), { key: "Unidentified" });
  });
  fireEvent.click(await ui.findByRole("option", { name: /Аналитик/ }));
  expect(draft.text).toBe(`${prefix}Проверь расчёт`);
  expect(input().value).toBe("Проверь расчёт");
  expect(sent).toEqual([]);
});
