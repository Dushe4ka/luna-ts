import { expect, test } from "bun:test";
import {
  type AutomationInputBinding,
  type AutomationNode,
  AutomationVersion,
} from "@luna/protocol";
import { automationCatalog } from "../../../../packages/core/src/automation/catalog.ts";
import { compileAutomation } from "../../../../packages/core/src/automation/compile.ts";
import { resolveInputs } from "../../../../packages/core/src/automation/expressions.ts";
import {
  availableFields,
  insertField,
  previewBinding,
} from "../../src/renderer/src/views/automation/bindingFields.ts";
import { resources } from "../../src/renderer/src/views/automation/Editor.tsx";
import { templates } from "../../src/renderer/src/views/automation/ScenarioTemplates.tsx";

test("каждый шаблон Desktop проходит проверку протокола и компиляцию ядра", () => {
  expect(new Set(templates.map((item) => item.title)).size).toBe(19);
  for (const { content, title } of templates) {
    const { graph } = AutomationVersion.parse(content);
    const plan = compileAutomation(graph, automationCatalog());
    expect(Array.isArray(plan), title).toBe(false);
  }
});

const source: AutomationNode = {
  type: "calculate",
  version: 1,
  nodeId: "price",
  inputs: {},
  config: { value: 720000 },
};

function insertPrice(withTrial: boolean, asText: boolean) {
  const value = { value: 720000 };
  const outputs = new Map([[source, { simulated: false, value }]]);
  const field = availableFields([source], withTrial ? outputs : undefined)[0];
  if (!field) throw Error("Нет поля суммы");
  const entry = insertField({ kind: "literal", value: "", source: "price" }, field, 0, 0, asText);
  if (!entry) throw Error("Поле не вставлено");
  const binding: AutomationInputBinding =
    entry.kind === "field"
      ? { kind: "field", nodeId: entry.source, field: entry.value }
      : { kind: "expression", text: entry.value };
  const actual = resolveInputs({ text: binding }, { id: "item", fields: { price: value } });
  expect(previewBinding(binding, [source], outputs)).toEqual(actual.text);
  return actual.text;
}

test("числовой вход сохраняет тип с пробой и без неё", () => {
  expect(insertPrice(false, false)).toBe(720000);
  expect(insertPrice(true, false)).toBe(720000);
});

test("после пробы вставка суммы в пустое сообщение даёт строку", () => {
  expect(insertPrice(true, true)).toBe("720000");
});

test("до пробы вставка объявленного числа в пустое сообщение тоже даёт строку", () => {
  expect(insertPrice(false, true)).toBe("720000");
});

test("подтверждение публикации различает два назначения уведомлений", () => {
  const nodes: AutomationNode[] = ["a", "b"].map((id) => ({
    type: "notify",
    version: 1,
    nodeId: id,
    config: {
      target: "chat",
      recipient: { kind: "recipient", ref: `chat_100_${id}` },
      text: "Сводка",
    },
    inputs: {},
  }));
  const result = resources({
    sessionId: `auto_${"0".repeat(64)}`,
    draftId: "d",
    automationId: "a",
    title: "Отчёт",
    baseVersion: 0,
    definitionRevision: 1,
    revision: 1,
    updatedAt: 0,
    content: {
      schemaVersion: 1,
      graph: { nodes, edges: [] },
      settings: {},
      dependencies: [],
      permissions: [],
    },
  });
  expect(result.lines).toHaveLength(2);
});
