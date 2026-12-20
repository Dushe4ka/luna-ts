/** @jsxImportSource react */
import { expect, test } from "bun:test";
import {
  type LunaClient,
  type ProviderModelsRequest,
  ServerError,
  type Settings,
} from "@luna/client";
import { act, fireEvent, render } from "@testing-library/react";
import { ProviderForm } from "../../src/renderer/src/views/settings/ProviderForm.tsx";
import { withDom } from "./setup.ts";

withDom();

function mount({
  offline = false,
  check,
  saveError,
  patchError,
}: {
  offline?: boolean;
  check?: () => Promise<unknown>;
  saveError?: Error;
  patchError?: Error;
} = {}) {
  const settings: Settings = {
    provider: "openai",
    model: "default",
    providers: [
      { name: "openai", kind: "preset", has_key: false },
      { name: "saved", kind: "custom", base_url: "https://saved.test", has_key: true },
    ],
    offline,
    access: "ask",
    max_concurrent: null,
    max_concurrent_effective: 4,
    max_cost: null,
    personal_dir: null,
  };
  const calls: ProviderModelsRequest[] = [];
  const first = Promise.withResolvers<string[] | null>();
  let checks = 0;
  const client = {
    providerModels: async (req: ProviderModelsRequest) => {
      calls.push(req);
      return calls.length === 1 ? first.promise : ["second"];
    },
    checkProvider: async () => {
      checks++;
      return check?.();
    },
    setKey: async () => {
      if (saveError) throw saveError;
    },
  } as unknown as LunaClient;
  const view = render(
    <ProviderForm
      client={client}
      settings={settings}
      patch={async () => {
        if (patchError) throw patchError;
        return settings;
      }}
    />,
  );
  const input = (label: string) => view.getByLabelText(label) as HTMLInputElement;
  const type = (label: string, value: string) =>
    act(() => {
      const el = input(label);
      el.focus();
      fireEvent.change(el, { target: { value } });
      fireEvent.keyUp(el, { key: "Unidentified" });
    });
  return { view, calls, first, input, type, checks: () => checks };
}

const waitForDiscovery = () =>
  act(async () => {
    await Bun.sleep(560);
  });

test("дебаунс, ручная модель, выбор и запоздалый ответ без проверки подключения", async () => {
  const { calls, type, first, input, checks, view } = mount();
  type("Ключ API", "part");
  type("Ключ API", "first-key");
  expect(calls).toHaveLength(0);
  await waitForDiscovery();
  expect(calls).toEqual([{ provider: "openai", key: "first-key" }]);
  type("Ключ API", "second-key");
  type("Модель", "manual");
  await waitForDiscovery();
  await act(async () => first.resolve(["stale"]));
  expect(view.container.textContent).not.toContain("stale");
  expect(input("Модель").value).toBe("manual");
  type("Доступные модели", "second");
  expect(input("Модель").value).toBe("second");
  type("Модель", "another");
  expect(input("Модель").value).toBe("another");
  expect(checks()).toBe(0);
});

test("смена URL снимает ключ и отменяет старый список", async () => {
  const { calls, type, first, input, view } = mount();
  type("Провайдер", "\u0000new");
  type("Адрес", "https://a.test/v1");
  type("Ключ API", "private");
  await waitForDiscovery();
  type("Адрес", "https://b.test/v1");
  expect(input("Ключ API").value).toBe("");
  await act(async () => first.resolve(["stale"]));
  expect(view.container.textContent).not.toContain("stale");
  await waitForDiscovery();
  expect(calls).toEqual([
    { base_url: "https://a.test/v1", key: "private" },
    { base_url: "https://b.test/v1" },
  ]);
  type("Провайдер", "saved");
  type("Адрес", "https://other.test");
  expect((view.getByText("Сохранить") as HTMLButtonElement).disabled).toBe(true);
});

test("проверка подключения не показывает текст сбоя сервера или транспорта", async () => {
  const error = "MARKER https://internal.test/v1?key=QUERY";
  for (const check of [
    async () => ({ ok: false, models: [], error }),
    async () => {
      throw new Error(error);
    },
  ]) {
    const { view } = mount({ check });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Проверить подключение" }));
    });
    expect(view.container.innerHTML).not.toMatch(/MARKER|QUERY|internal\.test/);
    expect(view.container.textContent).toContain("Проверьте адрес");
    view.unmount();
  }
});

test("отсутствие совместимого адреса проверки не считаем проблемой сети", async () => {
  const { view } = mount({
    check: async () => ({
      ok: false,
      models: [],
      error: "anthropic has no OpenAI-compatible address to check",
    }),
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Проверить подключение" }));
  });
  expect(view.container.textContent).not.toContain("доступ к сети");
  expect(view.container.textContent).toContain("совместимого с OpenAI адреса");
});

test("перенаправление списка моделей или чата требует проверки конечного адреса", async () => {
  for (const ok of [false, true]) {
    const { view } = mount({
      check: async () => ({
        ok,
        models: [],
        tools: "unknown",
        context: null,
        latency_ms: null,
        error: ok ? "chat: HTTP 307" : "models: HTTP 308",
      }),
    });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Проверить подключение" }));
    });
    expect(view.container.textContent).toContain("конечный адрес");
    expect(view.container.textContent).not.toContain("Подключено");
    view.unmount();
  }
});

test("без интернета сохраняется подсказка о сохранении своего адреса", async () => {
  const error =
    "В режиме «Без интернета» сначала сохраните адрес внутреннего сервера в настройках.";
  const { view } = mount({ offline: true, check: async () => ({ ok: false, models: [], error }) });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Проверить подключение" }));
  });
  expect(view.container.textContent).toContain("сохраните адрес внутреннего сервера");
});

test("при неверном адресе подсказываем формат без значения настройки", async () => {
  const patchError = new ServerError("MARKER", {
    code: "invalid_setting",
    detail: "base_url must be an http(s) URL",
  });
  const { view } = mount({ patchError });
  await act(async () => {
    fireEvent.click(view.getByText("Сохранить"));
  });
  expect(view.getByRole("alert").textContent).toContain("https://");
  expect(view.container.textContent).not.toContain("MARKER");
});

test("отказ принять ключ отличаем от потери ответа", async () => {
  const { view, type } = mount({
    saveError: new ServerError("MARKER", { code: "bad_key", status: 400 }),
  });
  type("Ключ API", "private");
  await act(async () => {
    fireEvent.click(view.getByText("Сохранить"));
  });
  expect(view.getByRole("alert").textContent).toContain("недопустимые символы");
  expect(view.container.textContent).not.toContain("MARKER");
});

test("при потере ответа на сохранение ключа исход не подтверждён", async () => {
  const { view, type } = mount({ saveError: new Error("MARKER") });
  type("Ключ API", "private");
  await act(async () => {
    fireEvent.click(view.getByText("Сохранить"));
  });
  expect(view.container.textContent).toContain("подтвердить сохранение ключа");
  expect(view.container.textContent).not.toContain("MARKER");
});

test("при сбое записи настроек не показываем ответ с адресом и ключом", async () => {
  const { view } = mount({ patchError: new Error("MARKER https://internal.test?token=QUERY") });
  await act(async () => {
    fireEvent.click(view.getByText("Сохранить"));
  });
  expect(view.getByRole("alert").textContent).not.toMatch(/MARKER|QUERY|internal\.test/);
});

test("без интернета форма не запрашивает облачный пресет", async () => {
  const { calls, type } = mount({ offline: true });
  type("Ключ API", "secret");
  await waitForDiscovery();
  expect(calls).toHaveLength(0);
});

test("если список недоступен, ручной ввод остаётся доступным", async () => {
  const { type, first, input, view } = mount();
  type("Ключ API", "secret");
  first.resolve(null);
  await waitForDiscovery();
  expect(view.getByText(/Не удалось получить список/)).toBeTruthy();
  type("Модель", "custom");
  expect(input("Модель").value).toBe("custom");
  expect(view.queryByLabelText("Доступные модели")).toBeNull();
});
