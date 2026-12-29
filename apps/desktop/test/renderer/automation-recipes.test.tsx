/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { type AutomationCard, AutomationVersion } from "@luna/protocol";
import { automationCatalog } from "../../../../packages/core/src/automation/catalog.ts";
import { compileAutomation } from "../../../../packages/core/src/automation/compile.ts";
import { cardKey } from "../../src/renderer/src/views/automation/Catalog.tsx";
import { presetOf, withPresets } from "../../src/renderer/src/views/automation/presets.ts";
import { templates } from "../../src/renderer/src/views/automation/ScenarioTemplates.tsx";

test("все шаблоны — графы из реальных блоков, имитация из веб-демо не переносится", () => {
  const catalog = automationCatalog();
  expect(templates).toHaveLength(19);
  for (const template of templates) {
    const { graph } = AutomationVersion.parse(template.content);
    const plan = compileAutomation(graph, catalog);
    expect({ title: template.title, issues: Array.isArray(plan) ? plan : [] }).toEqual({
      title: template.title,
      issues: [],
    });
  }
});
test("каждая настройка привязана к установленной версии и сохраняет её ограничения", () => {
  const cards: AutomationCard[] = [...automationCatalog().values()].map((c) => ({
    ...c,
    trigger: !!c.trigger,
    ports: [...c.ports],
    requires: [...c.requires],
    ...(c.type === "request" ? { unavailable: "нет сети" } : {}),
  }));
  const list = withPresets(cards);
  expect(list.length).toBeGreaterThanOrEqual(108);
  expect(new Set(list.map(cardKey)).size).toBe(list.length);
  for (const c of list.filter((c) => presetOf(c))) {
    const source = cards.find((prev) => prev.type === c.type && prev.version === c.version);
    expect(source).toBeDefined();
    expect(c.unavailable).toEqual(source?.unavailable);
  }
  expect(withPresets([])).toEqual([]);
});

test("Сумма договора — обе ветки выходят из условия, сумма читается локально", () => {
  const item = templates.find(({ title }) => title === "Сумма договора");
  const { graph } = AutomationVersion.parse(item?.content);
  expect(graph.nodes.map((n) => n.type)).toEqual(["file", "read", "if", "approval", "records"]);
  expect(graph.nodes[1]?.config.extract).toBe("amount");
  expect(graph.edges.slice(-2).map(({ from, to }) => [from.nodeId, from.port, to.nodeId])).toEqual([
    ["step3", "yes", "step4"],
    ["step3", "no", "step5"],
  ]);
});
