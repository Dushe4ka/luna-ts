/** @jsxImportSource react */
import { beforeEach, describe, expect, test } from "bun:test";
import type {
  LunaClient,
  Permissions,
  ProjectRow,
  ProviderCheck,
  ProviderCheckRequest,
  Settings as SettingsData,
  SettingsPatch,
} from "@luna/client";
import { ServerError } from "@luna/client";
import type { ProfileCard } from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { FULL_ACCESS_TEXT } from "../../src/renderer/src/components/FullAccessDialog.tsx";
import { isCustomServerDown, unreachableProvider } from "../../src/renderer/src/lib/model-error.ts";
import { readAppearance, useAppearance } from "../../src/renderer/src/state/appearance.ts";
import { useTaskState } from "../../src/renderer/src/state/commands.ts";
import type { OpenTask } from "../../src/renderer/src/state/projects.ts";
import { settingsChanged } from "../../src/renderer/src/state/settings.ts";
import { Settings, type SettingsSection } from "../../src/renderer/src/views/Settings.tsx";
import { SAFE_DENIES } from "../../src/renderer/src/views/settings/Access.tsx";
import { KEY_SAVED, TOOLS_NO } from "../../src/renderer/src/views/settings/ModelServer.tsx";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();

const PERSONAL = "/home/u/Documents/Luna";
const SHOP = "/home/u/Мои проекты/сайт";
const ZERO = { running: 0, queued: 0, waiting: 0, done: 0, error: 0 };
const SECRET = "sk-local-secret-123456";

function baseSettings(patch: Partial<SettingsData> = {}): SettingsData {
  return {
    provider: "openai",
    model: "gpt-test",
    providers: [
      { name: "openai", kind: "preset", default_model: "gpt-test", has_key: false },
      { name: "ollama", kind: "preset", base_url: "http://localhost:11434/v1", has_key: false },
    ],
    offline: false,
    access: "ask",
    max_concurrent: null,
    max_concurrent_effective: 4,
    max_cost: null,
    personal_dir: null,
    ...patch,
  };
}

const project = (workdir: string, name: string, extra: Partial<ProjectRow> = {}): ProjectRow => ({
  workdir,
  name,
  kind: "project",
  exists: true,
  counts: { ...ZERO },
  ...extra,
});

interface FakeOptions {
  settings?: SettingsData;
  projects?: ProjectRow[];
  rules?: Permissions;
  check?: ProviderCheck;
  /** `PUT /permissions` отвечает этой ошибкой. */
  putError?: Error;
  /** `GET /permissions` падает. */
  getError?: boolean;
  state?: Record<string, unknown>;
}

function fake(opts: FakeOptions = {}) {
  let settings = opts.settings ?? baseSettings();
  let projects = opts.projects ?? [project(SHOP, "сайт")];
  let rules: Permissions = opts.rules ?? { allow: [], ask: [], deny: [] };
  const calls = {
    patch: [] as SettingsPatch[],
    setKey: [] as [string, string, string | undefined][],
    check: [] as ProviderCheckRequest[],
    put: [] as Permissions[],
    addProject: [] as string[],
    removeProject: [] as string[],
    state: 0,
    getSettings: 0,
  };
  const client = {
    getSettings: async () => {
      calls.getSettings += 1;
      return settings;
    },
    patchSettings: async (body: SettingsPatch) => {
      calls.patch.push(body);
      const next = { ...settings };
      if (body.custom !== undefined && !("remove" in body.custom)) {
        const c = body.custom;
        next.providers = [
          ...settings.providers.filter((p) => p.name !== c.name),
          {
            name: c.name,
            kind: "custom",
            base_url: c.base_url,
            ...(c.default_model !== undefined ? { default_model: c.default_model } : {}),
            vision: c.vision === true,
            has_key: false,
          },
        ];
      }
      if (body.custom !== undefined && "remove" in body.custom) {
        const name = body.custom.name;
        next.providers = settings.providers.filter((p) => p.name !== name);
      }
      if (body.provider !== undefined) next.provider = body.provider;
      if (body.model !== undefined) next.model = body.model;
      if (body.offline !== undefined) next.offline = body.offline;
      if (body.access !== undefined) next.access = body.access as SettingsData["access"];
      if (body.max_concurrent !== undefined) next.max_concurrent = body.max_concurrent;
      if (body.max_cost !== undefined) next.max_cost = body.max_cost;
      settings = next;
      return settings;
    },
    setKey: async (provider: string, key: string, workdir?: string) => {
      calls.setKey.push([provider, key, workdir]);
      settings = {
        ...settings,
        providers: settings.providers.map((p) =>
          p.name === provider ? { ...p, has_key: true } : p,
        ),
      };
      return { ok: true, provider };
    },
    checkProvider: async (request: ProviderCheckRequest) => {
      calls.check.push(request);
      return (
        opts.check ?? {
          ok: true,
          latency_ms: 42,
          models: ["qwen3-32b"],
          tools: "yes",
          context: 32768,
          error: null,
        }
      );
    },
    listProjects: async () => projects,
    addProject: async (workdir: string) => {
      calls.addProject.push(workdir);
      if (workdir.includes("нет")) throw new ServerError("HTTP 400: not_a_directory");
      const row = project(workdir, "Личное", { kind: "personal" });
      projects = [row, ...projects];
      return row;
    },
    removeProject: async (workdir: string) => {
      calls.removeProject.push(workdir);
      projects = projects.filter((p) => p.workdir !== workdir);
    },
    getPermissions: async () => {
      if (opts.getError) throw new ServerError("HTTP 500: config_invalid");
      return rules;
    },
    putPermissions: async (body: Permissions) => {
      calls.put.push(body);
      if (opts.putError) throw opts.putError;
      rules = body;
      return rules;
    },
    state: async () => {
      calls.state += 1;
      return {
        model: "m",
        provider: settings.provider,
        access: "ask",
        offline: settings.offline,
        warnings: settings.offline
          ? [
              `provider "${settings.provider}" is not on the local network — it will not work offline`,
            ]
          : [],
        ...opts.state,
      };
    },
  } as unknown as LunaClient;
  /** Правила поменял кто-то другой (TUI, другой экран). */
  const setRules = (next: Permissions) => {
    rules = next;
  };
  return { client, calls, setRules };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  });
}

/** Как поле ввода: состояние задачи (метка «Офлайн») из `/state`. */
function OfflineProbe({ client, seen }: { client: LunaClient; seen: boolean[] }) {
  const { state } = useTaskState(client, "s-1", SHOP, false, null);
  if (state !== null) seen.push(state.offline);
  return null;
}

function Harness({
  client,
  initial,
  task = null,
  onApply,
}: {
  client: LunaClient | null;
  initial: SettingsSection;
  task?: OpenTask | null;
  onApply?: (card: ProfileCard) => void;
}) {
  const [section, setSection] = useState<SettingsSection>(initial);
  const [mode, setMode] = useState<"system" | "dark" | "light">("system");
  const appearance = useAppearance();
  return (
    <Settings
      client={client}
      bridge={{ importProfileFile: async () => null } as unknown as LunaBridge}
      {...(onApply ? { onApply } : {})}
      section={section}
      onSection={setSection}
      onClose={() => {}}
      theme={{ mode, setMode }}
      appearance={appearance}
      task={task}
    />
  );
}

async function mount(
  section: SettingsSection,
  opts: FakeOptions = {},
  task: OpenTask | null = null,
) {
  const f = fake(opts);
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(<Harness client={f.client} initial={section} task={task} />);
  });
  await settle();
  return { ...f, view: view as ReturnType<typeof render> };
}

/**
 * Ввод текста. В happy-dom react-dom загружен до регистрации DOM и следит за полями старым
 * путём (как в composer.test.tsx): фокус, change и keyUp.
 */
function type(input: HTMLElement, value: string) {
  act(() => {
    input.focus();
    fireEvent.change(input, { target: { value } });
    fireEvent.keyUp(input, { key: "Unidentified" });
  });
}

async function click(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el);
  });
  await settle();
}

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.motion;
});

describe("Модель и сервер", () => {
  test("«Когда Luna занята» меняет общий режим без выбора чата", async () => {
    const { client, calls } = fake();
    const changes: unknown[] = [];
    Object.assign(client, {
      messageQueue: async (id: string) => {
        expect(id).toBe("_");
        return { sessionId: id, mode: "queue", paused: false, items: [] };
      },
      queueAction: async (id: string, action: unknown) => {
        changes.push([id, action]);
        return { sessionId: id, mode: "interrupt", paused: false, items: [] };
      },
    });
    const view = render(<Harness client={client} initial="model" task={null} />);
    await settle();
    const group = within(view.getByRole("group", { name: "Когда Luna занята" }));
    expect(group.getByText(/В Telegram сообщения отправляются сразу/)).toBeTruthy();
    expect(group.getByRole("radio", { name: /В очередь/ })).toHaveProperty("checked", true);
    await click(group.getByRole("radio", { name: /Прерывать и отправлять/ }));
    expect(changes).toEqual([["_", { action: "mode", mode: "interrupt" }]]);
    expect(group.getByRole("radio", { name: /Прерывать и отправлять/ })).toHaveProperty(
      "checked",
      true,
    );
    expect(calls.patch).toEqual([]);
  });
  test("свой сервер: сохранить → patchSettings и setKey без папки; ключ не виден", async () => {
    // чистая установка: ни «Личного», ни проектов — ключ всё равно сохраняется (R6)
    const { view, calls } = await mount("model", { projects: [] });
    const q = within(view.container);
    fireEvent.change(q.getByLabelText("Провайдер"), { target: { value: "\u0000new" } });
    await settle();
    type(q.getByLabelText("Название"), "work");
    type(q.getByLabelText("Адрес"), "http://10.0.0.12:8000/v1");
    type(q.getByLabelText("Ключ API"), SECRET);
    type(q.getByLabelText("Модель"), "qwen3-32b");
    await click(q.getByRole("button", { name: "Сохранить" }));

    expect(calls.patch).toEqual([
      {
        custom: {
          name: "work",
          base_url: "http://10.0.0.12:8000/v1",
          default_model: "qwen3-32b",
          vision: false,
        },
        provider: "work",
        model: "qwen3-32b",
      },
    ]);
    expect(calls.setKey).toEqual([["work", SECRET, undefined]]);
    expect(calls.addProject).toEqual([]);
    // ответ своей записи уже в состоянии: GET /settings — только после ключа (has_key)
    expect(calls.getSettings).toBe(2);
    expect(q.getByText("Сохранено")).toBeTruthy();
    expect(q.getByText(KEY_SAVED)).toBeTruthy();
    expect((q.getByLabelText("Ключ API") as HTMLInputElement).value).toBe("");
    expect(view.container.innerHTML).not.toContain(SECRET);
  });

  test("неверное название — подсказка, ничего не отправлено", async () => {
    const { view, calls } = await mount("model");
    const q = within(view.container);
    fireEvent.change(q.getByLabelText("Провайдер"), { target: { value: "\u0000new" } });
    await settle();
    type(q.getByLabelText("Название"), "Мой Сервер");
    type(q.getByLabelText("Адрес"), "http://h:1/v1");
    await click(q.getByRole("button", { name: "Сохранить" }));
    expect(calls.patch).toEqual([]);
    expect(q.getByRole("alert").textContent).toContain("латинские строчные");
  });

  test("проверка: tools no — текст спеки дословно, один запрос по нажатию", async () => {
    const { view, calls } = await mount("model", {
      check: {
        ok: true,
        latency_ms: 87.4,
        models: ["llama-3"],
        tools: "no",
        context: null,
        error: null,
      },
    });
    const q = within(view.container);
    fireEvent.change(q.getByLabelText("Провайдер"), { target: { value: "\u0000new" } });
    await settle();
    type(q.getByLabelText("Адрес"), "http://192.168.1.20:8000/v1");
    await click(q.getByRole("button", { name: "Проверить подключение" }));
    expect(calls.check).toEqual([{ base_url: "http://192.168.1.20:8000/v1" }]);
    expect(q.getByText(TOOLS_NO)).toBeTruthy();
    expect(TOOLS_NO).toBe(
      "Модель отвечает, но не вызывает инструменты — Luna сможет только разговаривать",
    );
    expect(view.container.textContent).toContain("задержка 87 мс");
    expect(view.container.textContent).toContain("Окно контекста сервер не сообщил");
    // модель из списка проверки подставлена в пустое поле
    expect((q.getByLabelText("Модель") as HTMLInputElement).value).toBe("llama-3");
    // без нажатия повторных проверок нет
    await settle();
    expect(calls.check.length).toBe(1);
  });

  test("сохранённый провайдер проверяется по имени", async () => {
    const { view, calls } = await mount("model");
    await click(within(view.container).getByRole("button", { name: "Проверить подключение" }));
    expect(calls.check).toEqual([{ provider: "openai", model: "gpt-test" }]);
    expect(view.container.textContent).toContain("Модель вызывает инструменты");
    expect(view.container.textContent).toContain("32");
  });

  test("лимиты: одновременных запросов и стоимость; пусто — по умолчанию", async () => {
    const { view, calls } = await mount("model");
    const q = within(view.container);
    type(q.getByLabelText("Одновременных запросов к модели"), "2");
    type(q.getByLabelText("Лимит стоимости задачи, $"), "0,5");
    await click(q.getByRole("button", { name: "Сохранить лимиты" }));
    expect(calls.patch).toEqual([{ max_concurrent: 2, max_cost: 0.5 }]);
    type(q.getByLabelText("Одновременных запросов к модели"), "0");
    await click(q.getByRole("button", { name: "Сохранить лимиты" }));
    expect(calls.patch.length).toBe(1);
    expect(q.getByRole("alert").textContent).toContain("от 1");
  });
});

describe("Без интернета", () => {
  test("тумблер → patchSettings; состояние задачи перечитывается (метка «Офлайн»)", async () => {
    const f = fake();
    const seen: boolean[] = [];
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(
        <>
          <OfflineProbe client={f.client} seen={seen} />
          <Harness client={f.client} initial="offline" task={{ id: "s-1", workdir: SHOP }} />
        </>,
      );
    });
    await settle();
    expect(seen.at(-1)).toBe(false);
    const q = within(view?.container as HTMLElement);
    await click(q.getByRole("switch", { name: /Работать без интернета/ }));
    expect(f.calls.patch).toEqual([{ offline: true }]);
    expect(seen.at(-1)).toBe(true);
    expect(view?.container.textContent).toContain(
      "Провайдер «openai» не в локальной сети — в офлайне не заработает.",
    );
    expect(view?.container.textContent).toContain("Поиск в интернете");
  });
});

describe("Доступ", () => {
  test("старый режим виден отдельно, доступ по умолчанию не повышается", async () => {
    const { view, calls } = await mount("access", { settings: baseSettings({ access: "edits" }) });
    const q = within(view.container);
    expect(q.getByText(/Автоправки \(старый режим\)/)).toBeTruthy();
    expect(q.getAllByRole("radio").map((r) => r.getAttribute("value"))).toEqual([
      "ask",
      "auto",
      "full",
    ]);
    expect(q.queryByRole("radio", { checked: true })).toBeNull();
    expect(q.getByRole("radio", { name: /Запрашивать разрешение/ })).toBeTruthy();
    expect(q.getByRole("radio", { name: /Подтверждать за меня/ })).toBeTruthy();
    expect(calls.patch).toEqual([]);
  });

  test("правила добавляются и удаляются через PUT /permissions", async () => {
    const { view, calls } = await mount("access", {
      rules: { allow: [], ask: [], deny: ["fs:.env"] },
    });
    const q = within(view.container);
    type(q.getByLabelText("Новое правило: запрещено"), "execute:git push *");
    await click(q.getAllByRole("button", { name: "Добавить" })[2] as HTMLElement);
    expect(calls.put.at(-1)).toEqual({
      allow: [],
      ask: [],
      deny: ["fs:.env", "execute:git push *"],
    });
    await click(q.getByRole("button", { name: "Удалить правило fs:.env" }));
    expect(calls.put.at(-1)).toEqual({ allow: [], ask: [], deny: ["execute:git push *"] });
    expect(q.queryByRole("button", { name: "Удалить правило fs:.env" })).toBeNull();
  });

  test("неверное правило: текст ошибки, правило остаётся в поле", async () => {
    const { view } = await mount("access", {
      putError: Object.assign(new ServerError("HTTP 400: invalid_setting"), {
        code: "invalid_setting",
        detail: "allow: refusing to save 'write_file:*': it matches every path",
      }),
    });
    const q = within(view.container);
    const input = q.getByLabelText("Новое правило: разрешено") as HTMLInputElement;
    type(input, "write_file:*");
    await click(q.getAllByRole("button", { name: "Добавить" })[0] as HTMLElement);
    expect(q.getByRole("alert").textContent).toContain("matches every path");
    expect(input.value).toBe("write_file:*");
  });

  test("полный доступ по умолчанию: диалог → confirm_full; первый раз — предложение запретов", async () => {
    const { view, calls } = await mount("access");
    const q = within(view.container);
    await click(q.getByRole("radio", { name: /Полный доступ/ }));
    const dialog = within(view.baseElement).getByRole("alertdialog");
    expect(dialog.textContent).toContain(FULL_ACCESS_TEXT);
    // уровень по умолчанию — «всегда»: выбора области нет
    expect(within(dialog).queryByRole("radiogroup")).toBeNull();
    expect(calls.patch).toEqual([]);
    await click(within(dialog).getByRole("button", { name: "Включить" }));
    expect(calls.patch).toEqual([{ access: "full", confirm_full: true }]);
    expect(q.getByText("Добавить безопасные запреты?")).toBeTruthy();
    await click(q.getByRole("button", { name: "Добавить запреты" }));
    expect(calls.put.at(-1)).toEqual({ allow: [], ask: [], deny: [...SAFE_DENIES] });
    expect(SAFE_DENIES).toEqual(["fs:.env", "fs:~/.ssh/**", "execute:rm -rf *"]);
  });

  test("предложение необязательное и показывается один раз", async () => {
    const first = await mount("access");
    const q = within(first.view.container);
    await click(q.getByRole("radio", { name: /Полный доступ/ }));
    await click(within(first.view.baseElement).getByRole("button", { name: "Включить" }));
    await click(q.getByRole("button", { name: "Не нужно" }));
    expect(first.calls.put).toEqual([]);
    expect(q.queryByText("Добавить безопасные запреты?")).toBeNull();
    first.view.unmount();

    const second = await mount("access");
    const q2 = within(second.view.container);
    await click(q2.getByRole("radio", { name: /Полный доступ/ }));
    await click(within(second.view.baseElement).getByRole("button", { name: "Включить" }));
    expect(q2.queryByText("Добавить безопасные запреты?")).toBeNull();
  });

  test("правила не прочитались — запреты не предлагаются и предложение не помечено", async () => {
    const { view, calls } = await mount("access", { getError: true });
    const q = within(view.container);
    await click(q.getByRole("radio", { name: /Полный доступ/ }));
    await click(within(view.baseElement).getByRole("button", { name: "Включить" }));
    expect(calls.patch).toEqual([{ access: "full", confirm_full: true }]);
    expect(q.queryByText("Добавить безопасные запреты?")).toBeNull();
    expect(view.container.textContent).toContain("безопасные запреты предложим позже");
    expect(window.localStorage.getItem("luna.safeDeniesOffered")).toBeNull();
  });

  test("settings_changed — список правил перечитывается, чужая правка не теряется", async () => {
    const { view, calls, setRules } = await mount("access", {
      rules: { allow: [], ask: [], deny: ["fs:.env"] },
    });
    const q = within(view.container);
    expect(q.getByRole("list", { name: "Запрещено" }).textContent).toContain("fs:.env");
    // правило добавили в TUI: сервер шлёт settings_changed
    setRules({ allow: ["read:*"], ask: [], deny: ["fs:.env"] });
    await act(async () => {
      settingsChanged();
    });
    await settle();
    expect(q.getByRole("list", { name: "Разрешено" }).textContent).toContain("read:*");
    // запись идёт поверх свежего списка
    await click(q.getByRole("button", { name: "Удалить правило fs:.env" }));
    expect(calls.put.at(-1)).toEqual({ allow: ["read:*"], ask: [], deny: [] });
  });

  test("подсказка: правила — для новых задач, открытые — после /reload", async () => {
    const { view } = await mount("access");
    expect(view.container.textContent).toContain("Правила применяются к новым задачам");
    expect(view.container.textContent).toContain("/reload");
  });

  test("отмена диалога ничего не меняет; ниже full — сразу", async () => {
    const { view, calls } = await mount("access");
    const q = within(view.container);
    await click(q.getByRole("radio", { name: /Полный доступ/ }));
    await click(within(view.baseElement).getByRole("button", { name: "Отмена" }));
    expect(calls.patch).toEqual([]);
    await click(q.getByRole("radio", { name: /Подтверждать за меня/ }));
    expect(calls.patch).toEqual([{ access: "auto" }]);
  });
});

describe("Проекты", () => {
  test("«Убрать из списка» — только после подтверждения", async () => {
    const { view, calls } = await mount("projects", {
      projects: [project(PERSONAL, "Личное", { kind: "personal" }), project(SHOP, "сайт")],
    });
    const q = within(view.container);
    // путь — коротко, полностью — в подсказке
    expect(q.getByTitle(SHOP).textContent).toBe("~/Мои проекты/сайт");
    expect(q.queryByTitle(PERSONAL)).toBeNull();
    expect(q.getAllByRole("button", { name: /Убрать из списка/ }).length).toBe(1);
    await click(q.getByRole("button", { name: "Убрать из списка: сайт" }));
    const dialog = within(view.baseElement).getByRole("alertdialog");
    await click(within(dialog).getByRole("button", { name: "Отмена" }));
    expect(calls.removeProject).toEqual([]);
    await click(q.getByRole("button", { name: "Убрать из списка: сайт" }));
    await click(within(view.baseElement).getByRole("button", { name: "Убрать" }));
    expect(calls.removeProject).toEqual([SHOP]);
    expect(q.queryByText(SHOP)).toBeNull();
  });
});

describe("Внешний вид", () => {
  test("фон, густота и «меньше движения» сохраняются; data-motion на <html>", async () => {
    const { view } = await mount("appearance");
    const q = within(view.container);
    await click(q.getByRole("radio", { name: "Густо" }));
    await click(q.getByRole("switch", { name: /Меньше движения/ }));
    expect(document.documentElement.dataset.motion).toBe("reduce");
    await click(q.getByRole("switch", { name: /Фон/ }));
    expect(readAppearance()).toEqual({ background: false, density: "many", reduceMotion: true });
    // без фона густота недоступна
    const density = q.getByRole("radio", { name: "Густо" }).closest("fieldset");
    expect(density?.disabled).toBe(true);
    await click(q.getByRole("switch", { name: /Меньше движения/ }));
    expect(document.documentElement.dataset.motion).toBeUndefined();
  });

  test("битое значение в хранилище — значения по умолчанию", () => {
    window.localStorage.setItem("luna.appearance", "{нет");
    expect(readAppearance()).toEqual({ background: true, density: "medium", reduceMotion: false });
  });
});

describe("Окно настроек", () => {
  test("разделы переключаются; без связи — предупреждение", async () => {
    const { view } = await mount("model");
    const q = within(view.container);
    await click(q.getByRole("button", { name: "Внешний вид" }));
    expect(q.getByRole("heading", { name: "Внешний вид" })).toBeTruthy();
    expect(q.getByRole("button", { name: "Внешний вид" }).getAttribute("aria-current")).toBe(
      "page",
    );
    view.unmount();
    let offline: ReturnType<typeof render> | undefined;
    await act(async () => {
      offline = render(<Harness client={null} initial="access" />);
    });
    expect(offline?.container.textContent).toContain("Нет связи с Luna");
  });
});

describe("подсказка «свой сервер недоступен»", () => {
  const text = "network problem talking to work: network error: Unable to connect";

  test("разбор ошибки ядра", () => {
    expect(unreachableProvider(text)).toBe("work");
    expect(unreachableProvider("openai rejected the API key (x)")).toBeNull();
    expect(isCustomServerDown(text, new Set(["work"]))).toBe(true);
    expect(isCustomServerDown(text, new Set(["other"]))).toBe(false);
  });
});

describe("Профили агентов в настройках", () => {
  const card: ProfileCard = {
    record: {
      ref: { scope: "builtin", id: "analyst" },
      revision: "1",
      spec: {
        name: "Аналитик",
        instructions: "",
        target: "inherit",
        components: [],
        delegates: [],
        plugins: [],
        capabilities: ["read"],
      },
    },
    reviewId: "check",
    available: [],
    missing: [],
    blocked: [],
    recipients: [],
  };
  const otherCard: ProfileCard = {
    ...card,
    reviewId: "other",
    record: {
      ...card.record,
      ref: { scope: "builtin", id: "reviewer" },
      spec: { ...card.record.spec, name: "Ревьюер" },
    },
  };
  function setup() {
    const { client, calls } = fake({
      state: {
        lead_profile: {
          ref: card.record.ref,
          revision: "1",
          name: "Аналитик",
          reviewId: "check",
          status: "ready",
        },
      },
    });
    const catalogs: (string | null)[] = [];
    const extensions: string[] = [];
    client.profiles = async (id) => {
      catalogs.push(id);
      return { cards: [card, otherCard], components: [], providers: [], delegates: [] };
    };
    client.extensions = async (id) => {
      extensions.push(id);
      return { items: [], offline: true };
    };
    return { client, calls, catalogs, extensions };
  }

  test("загрузка по открытию, возврат из расширений с черновиком и выбор для чата", async () => {
    const { client, calls, catalogs, extensions } = setup();
    const applied: ProfileCard[] = [];
    const ui = render(
      <Harness
        client={client}
        initial="model"
        task={{ id: "chat", workdir: SHOP }}
        onApply={(value) => applied.push(value)}
      />,
    );
    await settle();
    const press = (name: string) => click(ui.getByRole("button", { name }));
    expect(catalogs).toEqual([]);
    expect(calls.state).toBe(0);
    await press("Профили агентов");
    expect(ui.getByRole("button", { name: /Аналитик.*В чате/ })).toBeTruthy();
    expect(calls.state).toBe(1);
    expect(extensions).toEqual([]);
    await press("Создать копию");
    type(ui.getByLabelText("Название"), "Моя копия");
    await press("Настроить расширения");
    expect(ui.getByRole("heading", { name: "Плагины" })).toBeTruthy();
    expect(ui.queryByRole("textbox", { name: "Название" })).toBeNull();
    expect(extensions).toEqual(["chat"]);
    expect(document.activeElement).toBe(ui.getByRole("button", { name: "Плагины" }));
    expect(calls.getSettings).toBe(1);
    act(() => settingsChanged());
    await settle();
    expect(catalogs).toEqual(["chat"]);
    expect(calls.state).toBe(1);
    await press("Профили агентов");
    expect((ui.getByLabelText("Название") as HTMLInputElement).value).toBe("Моя копия");
    expect(calls.state).toBe(2);
    expect(calls.getSettings).toBe(1);
    expect(catalogs).toEqual(["chat", "chat"]);
    await press("Отмена");
    expect(applied).toEqual([]);
    expect(ui.getByRole("button", { name: "Применить к чату" })).toHaveProperty("disabled", true);
    await click(ui.getByRole("button", { name: /^Ревьюер/ }));
    await press("Применить к чату");
    expect(applied).toEqual([otherCard]);
  });

  test("без задачи доступны личные профили и импорт, без связи видно предупреждение", async () => {
    const { client, calls, catalogs } = setup();
    const ui = render(<Harness client={client} initial="profiles" onApply={() => {}} />);
    await settle();
    expect(catalogs).toEqual([null]);
    expect(calls.state).toBe(0);
    expect(calls.getSettings).toBe(0);
    expect(ui.getByRole("button", { name: "Импортировать" })).toBeTruthy();
    expect(ui.queryByRole("button", { name: "Применить к чату" })).toBeNull();
    ui.rerender(<Harness client={null} initial="profiles" />);
    expect(ui.getByRole("status").textContent).toContain("Нет связи с Luna");
    expect(ui.queryByRole("button", { name: "Создать профиль" })).toBeNull();
  });
});
