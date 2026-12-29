/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { AutomationNode } from "@luna/protocol";
import { fireEvent, render } from "@testing-library/react";
import {
  type HttpConnection,
  HttpFields,
} from "../../src/renderer/src/views/automation/HttpFields.tsx";
import { withDom } from "./setup.ts";

withDom();

function editor(
  config: AutomationNode["config"],
  inputs: AutomationNode["inputs"] = {},
  connections?: readonly HttpConnection[] | null,
) {
  let current: AutomationNode = { type: "request", nodeId: "api", version: 1, config, inputs };
  function update(next: AutomationNode) {
    current = AutomationNode.parse(next);
    view.rerender(<HttpFields node={next} onChange={update} connections={connections} />);
  }
  const view = render(<HttpFields node={current} onChange={update} connections={connections} />);
  return {
    ...view,
    read: () => current,
    change: (label: RegExp, value: string) => {
      const control = view.getByLabelText(label);
      const emit = control.tagName === "SELECT" ? fireEvent.change : fireEvent.input;
      emit(control, { target: { value } });
    },
  };
}

test("GET по умолчанию, JSON и параметры записи, смена метода", () => {
  const form = editor({ url: "https://example.org", onError: "stop" });
  expect((form.getByLabelText("Метод") as HTMLSelectElement).value).toBe("GET");
  expect(form.queryByLabelText(/Тело запроса/)).toBeNull();
  form.change(/Метод/, "PUT");
  form.change(/Адрес API/, "https://example.org/orders");
  form.change(/Тело запроса/, '{"amount":12}');
  fireEvent.click(form.getByText("Параметры и заголовки"));
  form.change(/Параметры URL/, '{"id":3}');
  form.change(/Заголовки/, '{"X-Trace":"demo"}');
  form.change(/Таймаут/, "5000");
  expect(form.read().config).toEqual({
    url: "https://example.org/orders",
    method: "PUT",
    body: { amount: 12 },
    headers: { "X-Trace": "demo" },
    query: { id: 3 },
    timeoutMs: 5000,
    onError: "stop",
  });
  expect(form.getByText(/запросит подтверждение/)).toBeTruthy();
  form.change(/Таймаут/, "-1");
  expect(form.getByRole("alert").textContent).toContain("60 000");
  form.change(/Таймаут/, "");
  expect(form.read().config.timeoutMs).toBeUndefined();
  form.change(/Заголовки/, '{"Content-Type":"application/json","X-Trace":"demo"}');
  form.change(/Метод/, "GET");
  expect(form.read().config.headers).toEqual({ "X-Trace": "demo" });
  expect(form.read().config.body).toBeUndefined();
  expect(form.read().config.query).toEqual({ id: 3 });
});

test("Ошибочный JSON блокирует старую отправку, секреты не сохраняются", () => {
  const form = editor({ url: "https://example.org", method: "PATCH", body: { total: 1 } });
  form.change(/Тело запроса/, '{"total":');
  const field = form.getByLabelText(/Тело запроса/);
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(field.getAttribute("aria-describedby")).toBe(form.getByRole("alert").id);
  expect(form.read().config.body).toBe("");
  form.change(/Тело запроса/, '{"total":9}');
  expect(form.queryByRole("alert")).toBeNull();
  expect(form.read().config.body).toEqual({ total: 9 });
  form.change(/Адрес API/, "https://example.org?token=DEMO");
  form.change(/Тело запроса/, '{"customer":{"token":"DEMO"}}');
  form.change(/Заголовки/, '{"Authorization":"Bearer DEMO"}');
  form.change(/Параметры URL/, '{"api_key":"DEMO"}');
  expect(JSON.stringify(form.read())).not.toContain("DEMO");
  expect(form.read().config).toMatchObject({ url: "", body: "", headers: "", query: "" });
});

test("Внутренний маршрут и привязанное тело сохраняются при смене метода записи", () => {
  const ref = { id: "service", revision: "v1" };
  const inputs = { body: { kind: "field" as const, nodeId: "order", field: "result" } };
  const form = editor({ ref, method: "POST" }, inputs, [{ ...ref, label: "Склад" }]);
  expect(form.getByRole("option", { name: "Склад" })).toBeTruthy();
  expect(form.queryByLabelText(/Адрес API/)).toBeNull();
  expect(form.getByText(/берётся из входа/)).toBeTruthy();
  form.change(/Метод/, "PATCH");
  expect(form.read()).toMatchObject({ inputs, config: { ref, method: "PATCH" } });
  form.change(/Назначение/, "url");
  expect(form.read().config.ref).toBeUndefined();
  form.change(/Адрес API/, "https://example.org");
  form.change(/Назначение/, "ref");
  form.change(/^Подключение/, ref.id);
  expect(form.read().config).toEqual({ ref, method: "PATCH" });
  form.change(/Метод/, "GET");
  expect(form.read().inputs).toEqual({});
});

test("Изменившийся маршрут не выбирается автоматически, новая ревизия требует выбора", () => {
  const ref = { id: "warehouse", revision: "old" };
  const next = { ...ref, revision: "new" };
  const form = editor({ ref }, {}, [next]);
  expect(form.getByRole("alert").textContent).toContain("недоступно");
  expect(form.getByText("Внутренний сервис 1")).toBeTruthy();
  expect(form.read().config.ref).toEqual(ref);
  form.change(/^Подключение/, next.id);
  expect(form.read().config.ref).toEqual(next);
  expect(form.queryByRole("alert")).toBeNull();
});

test("При пустом списке нельзя указать произвольный маршрут", () => {
  const form = editor({ ref: "" }, {}, []);
  expect((form.getByLabelText(/^Подключение/) as HTMLSelectElement).disabled).toBe(true);
  expect(form.getByText("Нет разрешённых подключений")).toBeTruthy();
  expect(form.queryByLabelText(/Адрес API/)).toBeNull();
});
