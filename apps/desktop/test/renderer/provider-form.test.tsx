/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient, ProviderModelsRequest, Settings } from "@luna/client";
import { act, fireEvent, render } from "@testing-library/react";
import { ProviderForm } from "../../src/renderer/src/views/settings/ProviderForm.tsx";
import { withDom } from "./setup.ts";

withDom();

function mount(offline = false) {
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
    },
  } as unknown as LunaClient;
  const view = render(
    <ProviderForm client={client} settings={settings} patch={async () => settings} />,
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

test("без интернета форма не запрашивает облачный пресет", async () => {
  const { calls, type } = mount(true);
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
