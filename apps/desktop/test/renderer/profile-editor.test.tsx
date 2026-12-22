/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { type LunaClient, ServerError } from "@luna/client";
import type {
  PortableProfile,
  ProfileCard,
  ProfileCatalog,
  ProfileEdit,
  ProfileRef,
  ProfileSpec,
} from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { Profiles } from "../../src/renderer/src/views/settings/Profiles.tsx";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();

const model = { provider: "office", model: "local" };
const skill = { scope: "builtin", kind: "skill", name: "docs" } as const;
const server = { kind: "mcp", scope: "project", name: "docs" } as const;
function card(id: string, name: string, scope: ProfileRef["scope"] = "builtin"): ProfileCard {
  return {
    record: {
      ref: { id, scope },
      revision: "v1",
      spec: {
        name,
        instructions: "Указывай строки",
        target: "inherit",
        capabilities: ["read"],
        components: [],
        plugins: [],
        delegates: [],
      },
    },
    recipients: [{ role: "Ведущий", ...model, address: "http://model.internal" }],
    available: [],
    missing: [],
    blocked: [],
    reviewId: "review",
  };
}

async function mount(
  sessionId: string | null = "chat",
  load?: (id: string | null) => Promise<ProfileCatalog>,
) {
  const own = card("local", "Сводка", "user");
  const analyst = card("analyst", "Аналитик");
  analyst.record.spec.components = [{ ...skill, name: "old" }];
  analyst.record.spec.target = model;
  analyst.missing = ["Нет навыка old"];
  analyst.blocked = ["Недоступно офлайн"];
  const catalog: ProfileCatalog = {
    cards: [
      card("main", "Основной"),
      analyst,
      card("developer", "Разработчик"),
      card("reviewer", "Ревьюер"),
      own,
    ],
    components: [skill, server, { ...skill, scope: "user", issue: "Отключён" }],
    providers: [model],
    assignable: [],
    delegates: ["helper"],
  };
  const requests: (string | null)[] = [];
  const saves: ProfileEdit[] = [];
  const previews: ProfileSpec[] = [];
  const removed: unknown[] = [];
  const applied: ProfileCard[] = [];
  const files: PortableProfile[] = [];
  let extensions = 0;
  const client = {
    profiles: async (id: string | null) => {
      requests.push(id);
      return load ? load(id) : { ...catalog };
    },
    saveProfile: async (_id: string | null, edit: ProfileEdit) => {
      saves.push(edit);
      const saved = card(edit.previous?.id ?? "new", edit.spec.name, edit.scope);
      saved.record.spec = edit.spec;
      catalog.cards = [
        ...catalog.cards.filter(
          (c) =>
            c.record.ref.id !== saved.record.ref.id ||
            c.record.ref.scope !== saved.record.ref.scope,
        ),
        saved,
      ];
      return saved.record;
    },
    removeProfile: async (...args: unknown[]) => {
      removed.push(args);
      catalog.cards = catalog.cards.filter((c) => c !== own);
    },
    previewProfile: async (_id: string | null, spec: ProfileSpec) => {
      previews.push(spec);
      return { ...own, blocked: ["Сервер выключен"] };
    },
  };
  const bridge = {
    exportProfileFile: async (file: PortableProfile) => {
      files.push(file);
      return "saved";
    },
    importProfileFile: async () => ({ format: "luna-profile", version: 1, spec: own.record.spec }),
  } as unknown as LunaBridge;
  function view(active: boolean, id = sessionId) {
    return (
      <Profiles
        client={client as unknown as LunaClient}
        bridge={bridge}
        sessionId={id}
        active={active}
        onExtensions={() => extensions++}
        {...(id ? { onApply: (c: ProfileCard) => applied.push(c) } : {})}
      />
    );
  }
  const ui = render(view(true));
  await act(async () => {});
  const button = (name: string | RegExp) => ui.getByRole("button", { name }) as HTMLButtonElement;
  const click = async (name: string | RegExp) => {
    await act(async () => {
      fireEvent.click(button(name));
    });
  };
  function enter(label: string, value: string) {
    const input = ui.getByLabelText(label);
    input.focus();
    fireEvent.change(input, { target: { value } });
    fireEvent.keyUp(input, { key: "Unidentified" });
  }
  return {
    ui,
    view,
    button,
    click,
    enter,
    catalog,
    requests,
    saves,
    previews,
    removed,
    applied,
    files,
    client,
    extensions: () => extensions,
    analyst,
    own,
  };
}

test("встроенные профили открываются без запуска, заблокированный можно скопировать", async () => {
  const { ui, button, click, applied, files, requests, analyst } = await mount();
  for (const name of ["Основной", "Аналитик", "Разработчик", "Ревьюер"])
    expect(button(new RegExp(name))).toBeTruthy();
  expect(ui.getByText(/model.internal/)).toBeTruthy();
  await click(/Аналитик/);
  expect(ui.getByText(/Недоступно офлайн/)).toBeTruthy();
  expect(ui.getByText(/Нет навыка old/)).toBeTruthy();
  expect(button("Применить к чату").disabled).toBe(true);
  expect(ui.queryByRole("button", { name: /Изменить|Удалить/ })).toBeNull();
  await click("Экспортировать");
  expect(files).toHaveLength(0);
  const file: PortableProfile = {
    format: "luna-profile",
    version: 1,
    spec: { ...analyst.record.spec, target: "inherit" },
  };
  expect(ui.container.querySelector("pre")?.textContent).toBe(JSON.stringify(file, null, 2));
  await click("Сохранить JSON");
  expect(files).toEqual([file]);
  expect(analyst.record.spec.target).toEqual(model);
  await click(/Ревьюер/);
  expect(applied).toHaveLength(0);
  await click("Применить к чату");
  expect(applied[0]?.record.ref.id).toBe("reviewer");
  expect(requests).toEqual(["chat"]);
});

test("копия сохраняет черновик при обновлении расширений, выбор по источнику и явная проверка", async () => {
  const { ui, view, click, enter, catalog, requests, saves, previews, extensions, applied } =
    await mount();
  await click(/Аналитик/);
  await click("Создать копию");
  enter("Название", "Отчёт");
  enter("Инструкции", "Сверь суммы");
  const check = (name: RegExp) => ui.getByRole("checkbox", { name }) as HTMLInputElement;
  fireEvent.click(check(/old/));
  expect(check(/docs.*Отключён/).disabled).toBe(true);
  fireEvent.click(check(/docs.*Встроен/));
  fireEvent.click(check(/docs.*Проект/));
  fireEvent.click(check(/Команды/));
  fireEvent.click(check(/helper/));
  fireEvent.change(ui.getByLabelText("Модель"), {
    target: {
      value: (ui.getByRole("option", { name: /office.*local/ }) as HTMLOptionElement).value,
    },
  });
  fireEvent.change(ui.getByLabelText("Область"), { target: { value: "project" } });
  await click("Настроить расширения");
  expect(extensions()).toBe(1);
  ui.rerender(view(false));
  catalog.components = [...catalog.components, { ...skill, name: "tables" }];
  await act(async () => ui.rerender(view(true)));
  expect(check(/tables/)).toBeTruthy();
  expect(requests).toEqual(["chat", "chat"]);
  expect(previews).toEqual([]);
  await click("Проверить профиль");
  expect(ui.getByText(/Сервер выключен/)).toBeTruthy();
  expect(previews).toHaveLength(1);
  await click("Сохранить");
  expect(saves).toEqual([
    {
      scope: "project",
      spec: {
        name: "Отчёт",
        avatar: 1,
        instructions: "Сверь суммы",
        target: model,
        capabilities: ["read", "shell"],
        components: [skill, server],
        plugins: [],
        delegates: ["helper"],
      },
    },
  ]);
  expect(applied).toEqual([]);
});

test("без чата можно создать и импортировать личный шаблон, изменение проверяет ревизию", async () => {
  const { ui, button, click, enter, saves, requests } = await mount(null);
  expect(ui.queryByRole("button", { name: "Применить к чату" })).toBeNull();
  await click("Создать профиль");
  expect((ui.getByRole("option", { name: /Проект/ }) as HTMLOptionElement).disabled).toBe(true);
  expect(button("Сохранить").disabled).toBe(true);
  enter("Название", "Мой");
  await click("Сохранить");
  expect(saves[0]?.scope).toBe("user");
  await click("Импортировать");
  expect((ui.getByLabelText("Название") as HTMLInputElement).value).toBe("Сводка");
  expect(saves).toHaveLength(1);
  await click("Отмена");
  await click(/Сводка/);
  await click("Изменить");
  enter("Название", "Итоги");
  await click("Сохранить");
  expect(saves[1]?.previous).toEqual({ id: "local", revision: "v1" });
  expect(saves[1]?.spec.name).toBe("Итоги");
  expect(requests.every((id) => id === null)).toBe(true);
});

test("удаление только после подтверждения, Escape возвращает фокус", async () => {
  const { button, click, removed } = await mount();
  await click(/Сводка/);
  await click("Удалить");
  expect(removed).toEqual([]);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(document.activeElement).toBe(button("Удалить"));
  await click("Удалить");
  await click("Удалить профиль");
  expect(removed).toEqual([["chat", { scope: "user", id: "local" }, "v1"]]);
});

test("ответ для прошлой задачи не заменяет новый каталог", async () => {
  let resolve!: (value: ProfileCatalog) => void;
  const pending = new Promise<ProfileCatalog>((done) => {
    resolve = done;
  });
  const empty = { providers: [], components: [], delegates: [] };
  const { ui, view, button } = await mount("old", async (id) =>
    id === "old" ? pending : { ...empty, cards: [card("new", "Новый")] },
  );
  await act(async () => ui.rerender(view(true, "new")));
  await act(async () => resolve({ ...empty, cards: [card("old", "Старый")] }));
  expect(button(/Новый/)).toBeTruthy();
  expect(ui.queryByText("Старый")).toBeNull();
});

test("конфликт не закрывает форму, черновик можно сохранить отдельно", async () => {
  const { client, ui, click, enter, saves, own } = await mount();
  own.record.spec.assignments = [{ scope: "builtin", id: "reviewer" }];
  await click(/Сводка/);
  await click("Изменить");
  enter("Название", "Другая");
  const save = client.saveProfile;
  client.saveProfile = async () => {
    throw new ServerError("conflict", { status: 409, code: "profile_conflict" });
  };
  await click("Сохранить");
  expect(ui.getByRole("alert").textContent).toContain("копи");
  expect((ui.getByLabelText("Название") as HTMLInputElement).value).toBe("Другая");
  client.saveProfile = save;
  await click("Сохранить копию");
  expect(saves[0]?.previous).toBeUndefined();
  expect(saves[0]?.spec.name).toBe("Другая");
  expect(saves[0]?.spec.assignments ?? []).toEqual([]);
});

test("экспорт с моделью совпадает с текстом, повторное открытие снова выбирает inherit", async () => {
  const { click, files, ui } = await mount();
  await click(/Аналитик/);
  await click("Экспортировать");
  fireEvent.click(ui.getByRole("checkbox", { name: /Включить модель/ }));
  const shown = ui.container.querySelector("pre")?.textContent;
  await click("Сохранить JSON");
  expect(files[0]?.spec.target).toEqual(model);
  expect(shown).toBe(JSON.stringify(files[0], null, 2));
  await click("Экспортировать");
  expect(ui.container.querySelector("pre")?.textContent).toContain('"target": "inherit"');
  await click("Отмена");
  expect(files).toHaveLength(1);
});

test("при конфликте удаления обновление каталога требует нового подтверждения", async () => {
  const { client, ui, click, requests, removed } = await mount();
  await click(/Сводка/);
  client.removeProfile = async () => {
    throw new ServerError("conflict", { status: 409, code: "profile_conflict" });
  };
  await click("Удалить");
  await click("Удалить профиль");
  expect(ui.getByRole("alert").textContent).toContain("измен");
  await click("Обновить каталог");
  expect(requests).toHaveLength(2);
  expect(removed).toHaveLength(0);
  expect(ui.queryByRole("button", { name: "Удалить профиль" })).toBeNull();
});

test("ответ старой проверки не восстанавливает результат при возврате", async () => {
  const { client, ui, view, click, requests } = await mount();
  let resolve!: (value: ProfileCard) => void;
  client.previewProfile = async () =>
    new Promise<ProfileCard>((done) => {
      resolve = done;
    });
  await click("Создать копию");
  await click("Проверить профиль");
  ui.rerender(view(false));
  await act(async () => ui.rerender(view(true)));
  await act(async () => resolve({ ...card("test", "Тест"), blocked: ["Устарело"] }));
  expect(ui.queryByText("Устарело")).toBeNull();
  expect(requests).toHaveLength(2);
});

test("закрытый каталог не загружается, повтор после ошибки не создаёт чат", async () => {
  let calls = 0;
  const client = {
    profiles: async () => {
      if (++calls === 1) throw new Error("private");
      return { cards: [card("main", "Основной")], providers: [], components: [], delegates: [] };
    },
  } as unknown as LunaClient;
  const panel = (active: boolean) => (
    <Profiles
      active={active}
      sessionId={null}
      bridge={{} as LunaBridge}
      client={client}
      onExtensions={() => {}}
    />
  );
  const ui = render(panel(false));
  expect(calls).toBe(0);
  await act(async () => ui.rerender(panel(true)));
  expect(ui.getByRole("alert").textContent).not.toContain("private");
  await act(async () => {
    fireEvent.click(ui.getByRole("button", { name: "Повторить" }));
  });
  expect(calls).toBe(2);
  expect(ui.queryByRole("button", { name: /Экспортировать|Импортировать/ })).toBeNull();
});

test("проверка сообщает роли по-русски и освобождает место для новой проверки после правки", async () => {
  const { ui, click, client, enter } = await mount();
  const sample = card("temp", "Пример");
  sample.recipients = [
    { role: "main, vision, delegate:helper", ...model, address: "http://model.internal" },
  ];
  client.previewProfile = async () => sample;
  await click("Создать копию");
  await click("Проверить профиль");
  const roles = ui.getByText(/Ведущий.*изображения.*исполнитель helper/);
  expect(roles.closest("details")?.open).toBe(false);
  enter("Инструкции", "Пример");
  expect(ui.queryByText(/исполнитель helper/)).toBeNull();
});

test("адрес и роли доступны в «Подробнее», при смене профиля раздел закрывается", async () => {
  const sample = card("main", "Основной");
  sample.recipients = [
    {
      role: "main, fast, plan, vision, summarize, strong",
      ...model,
      address: "http://model.internal",
    },
  ];
  const { ui, click } = await mount(null, async () => ({
    cards: [sample, card("analyst", "Аналитик")],
    providers: [],
    components: [],
    delegates: [],
  }));
  const summary = ui.getByText("Подробнее");
  const details = summary.closest("details");
  expect(details?.open).toBe(false);
  expect(ui.getByText(/сложные задачи/).closest("details")).toBe(details);
  expect(ui.getByText("http://model.internal").closest("details")).toBe(details);
  fireEvent.click(summary);
  expect(details?.open).toBe(true);
  await click(/Аналитик/);
  expect(ui.getByText("Подробнее").closest("details")?.open).toBe(false);
});

test("основные действия сгруппированы, о метках MCP есть предупреждение при выборе и правке", async () => {
  const sample = card("main", "Основной");
  sample.record.spec.components = [server];
  const { ui, button, click } = await mount("chat", async () => ({
    cards: [sample],
    providers: [],
    components: [server],
    delegates: [],
  }));
  const notice = /сам MCP-сервер.*не гарантиру/;
  expect(ui.getByText(notice)).toBeTruthy();
  const actions = ui.getByRole("group", { name: /Действия с профилем/ });
  expect(actions.contains(button("Применить к чату"))).toBe(true);
  expect(actions.contains(button("Создать копию"))).toBe(true);
  await click("Создать копию");
  expect(ui.getByText(notice).closest("fieldset")?.querySelector("legend")?.textContent).toBe(
    "Серверы MCP",
  );
  expect(
    ui.getByRole("group", { name: "Действия с черновиком" }).contains(button("Сохранить")),
  ).toBe(true);
});

test("поручения выбирают по области и ID независимо от исполнителей subagents.toml", async () => {
  const { ui, catalog, click, previews, saves } = await mount();
  expect(ui.getByText(/все подходящие профили и временные роли/i)).toBeTruthy();
  const peer = card("local", "Сверка", "project");
  const personal = card("main", "Сверка", "user");
  catalog.cards.push(peer, personal);
  await click(/Сводка.*Личный/);
  await click("Изменить");
  const group = ui.getByRole("group", { name: "Поручения профилям" });
  const check = (name: RegExp) => ui.getByRole("checkbox", { name }) as HTMLInputElement;
  expect(ui.queryByRole("checkbox", { name: /Основной|Сводка/ })).toBeNull();
  expect(group.querySelectorAll("input")).toHaveLength(5);
  expect(group.contains(check(/helper/))).toBe(false);
  expect(ui.getByRole("group", { name: /subagents.toml/ }).contains(check(/helper/))).toBe(true);
  expect(group.textContent).toContain("только отмеченным");
  const other = check(/Сверка.*Проектный/);
  other.focus();
  fireEvent.click(other);
  expect(document.activeElement).toBe(other);
  fireEvent.click(check(/Сверка.*Личный/));
  fireEvent.click(check(/helper/));
  await click("Проверить профиль");
  expect(previews[0]?.assignments).toEqual([peer.record.ref, personal.record.ref]);
  fireEvent.click(check(/Сверка.*Личный/));
  expect(ui.queryByText(/Сервер выключен/)).toBeNull();
  await click("Сохранить");
  expect(saves[0]?.spec.assignments).toEqual([peer.record.ref]);
  expect(saves[0]?.spec.delegates).toEqual(["helper"]);
  expect(ui.getByText("Сверка (Проектный)")).toBeTruthy();
  await click("Изменить");
  expect(check(/Сверка.*Проектный/).checked).toBe(true);
  fireEvent.click(check(/Сверка.*Проектный/));
  await click("Сохранить");
  expect(saves[1]?.spec.assignments ?? []).toEqual([]);
  expect(saves[1]?.spec.delegates).toEqual(["helper"]);
});

test("недоступную ссылку можно снять, повторные ссылки не дублируются при сохранении", async () => {
  const { ui, own, click, saves, analyst } = await mount();
  const lost = { scope: "project", id: "lost" } as const;
  const ref = analyst.record.ref;
  own.record.spec.assignments = [ref, { ...ref }, lost, { ...lost }];
  await click(/Сводка/);
  await click("Изменить");
  const missing = ui.getByRole("checkbox", { name: /lost.*Проектный.*нет в каталоге/i });
  expect((missing as HTMLInputElement).checked).toBe(true);
  expect(missing.closest("fieldset")?.querySelector("input")).toBe(missing as HTMLInputElement);
  expect(
    (ui.getByRole("checkbox", { name: /Аналитик.*Встроенный/ }) as HTMLInputElement).checked,
  ).toBe(true);
  await click("Сохранить");
  expect(saves[0]?.spec.assignments).toEqual([ref, lost]);
  await click("Изменить");
  const stale = ui.getByRole("checkbox", { name: /lost/ });
  stale.focus();
  fireEvent.click(stale);
  expect(ui.queryByRole("checkbox", { name: /lost/ })).toBeNull();
  expect(
    ui.getByRole("group", { name: "Поручения профилям" }).contains(document.activeElement),
  ).toBe(true);
  await click("Сохранить");
  expect(saves[1]?.spec.assignments).toEqual([ref]);
  expect(own.record.spec.assignments).toHaveLength(4);
});

test("новый профиль и копии не получают поручений автоматически", async () => {
  const { ui, click, enter, saves, analyst } = await mount();
  analyst.record.spec.assignments = [{ scope: "builtin", id: "developer" }];
  for (const source of ["Основной", "Аналитик", null]) {
    if (source) await click(new RegExp(source));
    await click(source ? "Создать копию" : "Создать профиль");
    const group = ui.getByRole("group", { name: "Поручения профилям" });
    expect(group.querySelector("input:checked")).toBeNull();
    enter("Название", "Мой профиль");
    await click("Сохранить");
    expect(saves.at(-1)?.spec.assignments ?? []).toEqual([]);
  }
  expect(analyst.record.spec.assignments).toHaveLength(1);
});

test("на пределе в 64 поручения можно заменить недоступную ссылку", async () => {
  const { ui, click, own, saves } = await mount();
  own.record.spec.assignments = Array.from({ length: 64 }, (_, i) => ({
    scope: "user",
    id: `lost-${i}`,
  }));
  await click(/Сводка/);
  await click("Изменить");
  const reviewer = ui.getByRole("checkbox", { name: /Ревьюер/ }) as HTMLInputElement;
  expect(reviewer.disabled).toBe(true);
  fireEvent.click(ui.getByRole("checkbox", { name: /lost-63/ }));
  expect(reviewer.disabled).toBe(false);
  fireEvent.click(reviewer);
  await click("Сохранить");
  expect(saves[0]?.spec.assignments).toHaveLength(64);
  expect(saves[0]?.spec.assignments?.at(-1)).toEqual({ scope: "builtin", id: "reviewer" });
});

test("ссылка на установленный пакет не выдаёт доступ, возврат сохраняет черновик", async () => {
  const { client, click, ui, view, enter, saves } = await mount();
  const profiles: ProfileRef[] = [];
  Object.assign(client, {
    listPlugins: async () => ({
      items: [
        {
          name: "Итоги встречи",
          id: "pkg",
          installed: true,
          scope: "user",
          version: "1",
          revision: "r",
          format: "portable",
          origin: "ZIP",
          description: "",
          issues: [],
          parts: [{ kind: "skill", name: "decisions" }],
          profiles,
        },
      ],
      mode: "local",
      total: 1,
      sources: [],
    }),
  });
  await click(/Сводка/);
  await click("Изменить");
  const originalText = "Не потерять инструкции";
  enter("Инструкции", originalText);
  await click("Настроить расширения");
  ui.rerender(view(false));
  await act(async () => ui.rerender(view(true)));
  const link = ui.getByRole("checkbox", { name: /Итоги встречи.*decisions.*доступ не выдан/i });
  fireEvent.click(link);
  await click("Настроить расширения");
  ui.rerender(view(false));
  profiles.push({ scope: "user", id: "local" });
  await act(async () => ui.rerender(view(true)));
  expect(
    (ui.getByRole("checkbox", { name: /Итоги встречи.*доступ выдан/i }) as HTMLInputElement)
      .checked,
  ).toBe(true);
  await click("Сохранить");
  expect(saves[0]?.spec.instructions).toBe(originalText);
  expect(saves[0]?.spec.plugins).toEqual(["pkg:pkg"]);
  const tile = ui.getByRole("button", { name: /Сводка.*Личный/ });
  expect(tile.textContent).toContain("Итоги встречи");
  expect(tile.textContent).toContain("decisions");
  expect(saves[0]?.spec.components).toEqual([]);
});

test("синхронизация ссылок при выдаче доступа не делает правки инструкций устаревшими", async () => {
  const { catalog, own, ui, click, view, enter, saves } = await mount();
  await click(/Сводка/);
  await click("Изменить");
  enter("Инструкции", "Мой текст");
  fireEvent.click(ui.getByRole("radio", { name: /коралловый/i }));
  await click("Настроить расширения");
  ui.rerender(view(false));
  const fresh = structuredClone(own);
  fresh.record.revision = "v2";
  fresh.record.spec.plugins = ["pkg:notes"];
  catalog.cards = catalog.cards.map((c) => (c === own ? fresh : c));
  await act(async () => ui.rerender(view(true)));
  await click("Сохранить");
  expect(saves[0]?.spec.instructions).toBe("Мой текст");
  expect(saves[0]?.spec.avatar).toBe(2);
  expect(saves[0]?.spec.plugins).toEqual(["pkg:notes"]);
  expect(saves[0]?.previous?.revision).toBe("v2");
});
test("обновление ссылки вместе с чужой правкой профиля сохраняет защиту от конфликта", async () => {
  const { catalog, own, ui, click, view, enter, saves } = await mount();
  await click(/Сводка/);
  await click("Изменить");
  enter("Инструкции", "Черновик");
  await click("Настроить расширения");
  ui.rerender(view(false));
  const fresh = structuredClone(own);
  fresh.record.revision = "v2";
  fresh.record.spec.plugins = ["pkg:notes"];
  fresh.record.spec.instructions = "Правки в другом окне";
  catalog.cards = catalog.cards.map((c) => (c === own ? fresh : c));
  await act(async () => ui.rerender(view(true)));
  await click("Сохранить");
  expect(saves[0]?.previous?.revision).toBe("v1");
  expect(saves[0]?.spec.instructions).toBe("Черновик");
});

test("карточка показывает назначение и состав, выбор не применяет роль к чату", async () => {
  const sample = card("personal", "Выписки", "user");
  sample.record.spec.components = [skill, { ...server, name: "reports" }];
  sample.record.spec.plugins = ["pkg:notes"];
  sample.blocked = ["Плагин выключен"];
  const { ui, button, click, applied } = await mount("chat", async () => ({
    cards: [card("main", "Основной"), sample],
    components: [],
    providers: [],
    delegates: [],
  }));
  const tile = button(/Выписки.*Личный/);
  expect(tile.querySelector("img")).toBeTruthy();
  for (const text of ["Указывай строки", "docs", "reports", "notes"]) {
    expect(tile.textContent).toContain(text);
  }
  await click(/Выписки/);
  expect(tile.getAttribute("aria-pressed")).toBe("true");
  expect(button(/Основной.*В чате/).getAttribute("aria-pressed")).toBe("false");
  expect(ui.getByText("Плагин выключен").closest("details")).toBeNull();
  expect(applied).toHaveLength(0);
});

test("семь портретов, выбор при создании и смена при редактировании, перенос через JSON", async () => {
  const { ui, click, enter, saves, button, files, own } = await mount();
  await click("Создать профиль");
  const options = () => ui.getAllByRole("radio") as HTMLInputElement[];
  expect(options()).toHaveLength(7);
  const portraits = options().map((input) => input.closest("label")?.querySelector("img")?.src);
  expect(new Set(portraits).size).toBe(7);
  for (const src of portraits) expect(src).toBeTruthy();
  enter("Название", "Счета");
  fireEvent.click(ui.getByRole("radio", { name: /золот/i }));
  await click("Сохранить");
  expect(saves[0]?.spec.avatar).toBe(6);
  expect(button(/Счета/).querySelector("img")?.src).toBe(portraits[6]);
  await click("Изменить");
  expect(options()[6]?.checked).toBe(true);
  fireEvent.click(ui.getByRole("radio", { name: /синий/i }));
  await click("Сохранить");
  expect(saves[1]?.spec.avatar).toBe(0);
  expect(button(/Счета/).querySelector("img")?.src).toBe(portraits[0]);
  await click("Экспортировать");
  await click("Сохранить JSON");
  expect(files[0]?.spec.avatar).toBe(0);
  own.record.spec.avatar = 4;
  await click("Импортировать");
  expect(options()[4]?.checked).toBe(true);
});
