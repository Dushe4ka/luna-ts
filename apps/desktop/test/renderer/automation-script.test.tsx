/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { AutomationNode } from "@luna/protocol";
import { fireEvent, render } from "@testing-library/react";
import { ScriptFields } from "../../src/renderer/src/views/automation/ScriptFields.tsx";
import { withDom } from "./setup.ts";

withDom();

function editor() {
  let current: AutomationNode = {
    nodeId: "s",
    type: "script",
    version: 1,
    config: { onError: "stop" },
    inputs: { value: { kind: "field", nodeId: "order", field: "amount" } },
  };
  function update(node: AutomationNode) {
    current = AutomationNode.parse(node);
    view.rerender(<ScriptFields node={current} onChange={update} />);
  }
  const view = render(<ScriptFields node={current} onChange={update} />);
  const code = view.getByLabelText("Код шага") as HTMLTextAreaElement;
  const language = view.getByLabelText("Язык") as HTMLSelectElement;
  return { ...view, code, language, read: () => current };
}

test("код и привязка сохраняются при смене языка, подсказки меняются", () => {
  const form = editor();
  expect(form.language.value).toBe("javascript");
  const js = form.code.placeholder;
  fireEvent.input(form.code, { target: { value: js } });
  expect(form.read().config).toEqual({ onError: "stop", language: "javascript", code: js });
  fireEvent.blur(form.code);
  expect(form.queryByRole("alert")).toBeNull();
  fireEvent.change(form.language, { target: { value: "python" } });
  expect(form.code.value).toBe(js);
  expect(form.code.getAttribute("aria-invalid")).toBe("true");
  expect(form.code.getAttribute("aria-describedby")).toBe(form.getByRole("alert").id);
  const py = form.code.placeholder;
  expect(py).toContain('input["value"]');
  fireEvent.input(form.code, { target: { value: py } });
  fireEvent.blur(form.code);
  expect(form.queryByRole("alert")).toBeNull();
  expect(form.read().config).toEqual({ onError: "stop", language: "python", code: py });
  expect(form.read().inputs.value).toEqual({ kind: "field", nodeId: "order", field: "amount" });
  fireEvent.click(form.getByText("Что поддерживается"));
  expect(form.getByText(/\.strip\(\)/)).toBeTruthy();
});

test("проверка при потере фокуса сохраняет черновик и не выводит код в ошибке", () => {
  const form = editor();
  fireEvent.input(form.code, { target: { value: "PRIVATE_CODE()" } });
  expect(form.queryByRole("alert")).toBeNull();
  fireEvent.blur(form.code);
  expect(form.getByRole("alert").textContent).not.toContain("PRIVATE_CODE");
  expect(form.read().config.code).toBe("PRIVATE_CODE()");
});

test("при смене языка стартовый пример остаётся рабочим", () => {
  const form = editor();
  fireEvent.input(form.code, { target: { value: "return input.value;" } });
  fireEvent.change(form.language, { target: { value: "python" } });
  expect(form.code.value).toBe('return input["value"]');
  expect(form.queryByRole("alert")).toBeNull();
  fireEvent.change(form.language, { target: { value: "javascript" } });
  expect(form.code.value).toBe("return input.value;");
});
