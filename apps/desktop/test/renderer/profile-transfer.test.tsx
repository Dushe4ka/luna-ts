/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { ProfileTransfer } from "../../src/renderer/src/components/ProfileTransfer.tsx";
import { withDom } from "./setup.ts";

withDom();
test("Перенос только явно введённого текста, без команды и обращения к модели", () => {
  const sent: string[] = [];
  const view = render(
    <ProfileTransfer
      history={false}
      name="Аналитик"
      previous="Основной"
      recipients={[{ provider: "local", address: "http://localhost", role: "main", model: "test" }]}
      capabilities={["read"]}
      busy={false}
      onCancel={() => {}}
      onProceed={(s) => sent.push(s ?? "")}
    />,
  );
  fireEvent.click(view.getByText("Подготовить сводку"));
  const field = view.getByLabelText("Текст сводки") as HTMLTextAreaElement;
  expect(field.value).toBe("");
  expect(document.activeElement === field).toBe(true);
  expect(view.getByText("Перейти с черновиком").hasAttribute("disabled")).toBe(true);
  fireEvent.change(field, { target: { value: "/reload и @private.md" } });
  fireEvent.keyUp(field, { key: "Unidentified" });
  expect(sent).toEqual([]);
  fireEvent.click(view.getByText("Перейти с черновиком"));
  expect(sent).toEqual(["/reload и @private.md"]);
});

test("Получатель виден по модели, адреса и роли обоих профилей раскрываются отдельно", () => {
  const view = render(
    <ProfileTransfer
      history={false}
      name="Аналитик"
      previous="Основной · первая · https://one.test"
      recipients={[
        { provider: "local", address: "https://two.test", role: "main, fast", model: "вторая" },
        { provider: "local", address: "https://three.test", role: "vision", model: "третья" },
      ]}
      capabilities={["read"]}
      busy={false}
      onCancel={() => {}}
      onProceed={() => {}}
    />,
  );
  const dialog = view.getByRole("alertdialog").cloneNode(true) as HTMLElement;
  const details = dialog.querySelector("details");
  expect(details?.open).toBe(false);
  expect(details?.textContent).toContain("https://one.test");
  expect(details?.textContent).toContain("https://two.test");
  expect(details?.textContent).toContain("https://three.test");
  expect(details?.textContent).toContain("быстрые задачи");
  details?.remove();
  expect(dialog.textContent).toContain("вторая");
  expect(dialog.textContent).not.toContain("https://");
  expect(dialog.textContent).not.toContain("быстрые задачи");
  expect(dialog.textContent).not.toContain("третья");
});
