import {
  AutomationId,
  type AutomationInputBinding,
  type AutomationNode,
  type AutomationValue,
  transformFor,
} from "@luna/protocol";
import { resolveInputs } from "../../../../../../../packages/core/src/automation/expressions.ts";
import { type Outputs, previewValue, publicName } from "./trialData.ts";

export interface Field {
  source: AutomationNode;
  path: string[];
  name: string;
  type: string;
  value?: AutomationValue;
  simulated?: boolean;
}

export function valueType(value: AutomationValue) {
  if (value === null) return "Пусто";
  if (Array.isArray(value)) return "Список";
  if (typeof value === "number") return "Число";
  if (typeof value === "boolean") return "Да / нет";
  if (typeof value === "string") return "Текст";
  return "Объект";
}

export function formatValue(value: AutomationValue) {
  if (value === null) return "null";
  if (Array.isArray(value)) return `Элементов · ${value.length}`;
  if (typeof value === "object") return `Полей · ${Object.keys(value).length}`;
  if (typeof value === "boolean") return value ? "Да" : "Нет";
  return String(value) || "«»";
}

function pathText(path: string[]) {
  return path
    .map((key, i) =>
      /^[\p{L}_][\p{L}\p{M}\d_]*$/u.test(key) ? (i ? "." : "") + key : `[${JSON.stringify(key)}]`,
    )
    .join("");
}

// Описания выходов до первой пробы. Значения берём только из ответа сервера.
function declared(node: AutomationNode): [string, string][] {
  if (transformFor(node.type)) return [["value", "Результат"]];
  switch (node.type) {
    case "form":
      return String(node.config.fields ?? "")
        .split(/[,\n]/)
        .map((n) => n.trim())
        .filter(publicName)
        .map((k) => [k, "Текст"]);
    case "webhook":
      return [];
    case "table":
      return [
        ["row", "Строка"],
        ["path", "Путь"],
      ];
    case "script":
      return [["value", "Результат"]];
    case "records":
      return node.config.operation === "list"
        ? [
            ["rows", "Список"],
            ["count", "Число"],
          ]
        : [
            ["key", "Ключ"],
            ["value", "Значение"],
          ];
    case "approval":
      return [
        ...new Set([
          "decision",
          ...Object.keys(node.inputs),
          ...(Array.isArray(node.config.fields)
            ? node.config.fields.flatMap((f) =>
                f && typeof f === "object" && "name" in f ? [String(f.name)] : [],
              )
            : []),
        ]),
      ]
        .filter(publicName)
        .map((k) => [k, "После согласования"]);
    case "rss":
    case "web":
      return [
        ["title", "Текст"],
        ["text", "Текст"],
        ["url", "Ссылка"],
      ];
    case "signal":
      return [
        ["name", "Текст"],
        ["text", "Текст"],
        ["eventId", "Номер события"],
      ];
    case "calculate":
      return [["value", "Число"]];
    case "log":
    case "template":
      return [["text", "Текст"]];
    case "file":
      return [["path", "Текст"]];
    case "read":
    case "ocr":
      return node.config.extract === "amount"
        ? [
            ["amount", "Число"],
            ["kopecks", "Число"],
            ["overMillion", "Да / нет"],
          ]
        : node.config.as === "file"
          ? []
          : [["text", "Текст"]];
    case "transform":
      return Object.keys(node.inputs)
        .filter(publicName)
        .map((k) => [k, "По пробе"]);
    default:
      return [];
  }
}

export function availableFields(sources: AutomationNode[], outputs: Outputs | undefined) {
  const fields: Field[] = [];
  for (const source of sources) {
    const step = outputs?.get(source);
    if (!step) {
      for (const [name, type] of declared(source))
        fields.push({ source, name, type, path: [name] });
      continue;
    }
    function visit(value: AutomationValue, path: string[]) {
      if (path.length || value === null || typeof value !== "object" || Array.isArray(value)) {
        fields.push({
          source,
          path,
          name: pathText(path) || "Результат",
          type: valueType(value),
          value,
          simulated: step?.simulated === true,
        });
      }
      if (!value || typeof value !== "object" || path.length >= 32) return;
      for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
    }
    visit(step.value, []);
  }
  return fields;
}

export function fieldReference(nodeId: string, path: string[]) {
  return [nodeId, ...path].map((key) => `[${JSON.stringify(key)}]`).join("");
}

// Внутри {{…}} вставляем операнд. Кавычки и экранированные скобки остаются текстом.
function insertionContext(text: string) {
  const end = text.length;
  let inside = false;
  let quoted = false;
  for (let i = 0; i < end; i++) {
    if (!inside) {
      if (text[i - 1] !== "\\" && text.startsWith("{{", i) && i + 1 < end) {
        inside = true;
        i++;
      }
    } else if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text.startsWith("}}", i) && i + 1 < end) {
      inside = false;
      i++;
    }
  }
  return quoted ? "quoted" : inside ? "expression" : "text";
}

export interface Entry {
  kind: AutomationInputBinding["kind"];
  value: string;
  source: string;
}

export function insertField(
  entry: Entry,
  field: Field,
  start: number,
  end: number,
  asText = false,
) {
  const { kind, value } = entry;
  const source = field.source.nodeId;
  const key = field.path[0];
  const stringify = asText && typeof field.value !== "string";
  if (
    (kind === "field" || kind === "auto" || (kind === "literal" && !value && !asText)) &&
    key &&
    field.path.length === 1 &&
    AutomationId.safeParse(key).success &&
    !stringify
  ) {
    return { kind: "field" as const, source, value: key, caret: key.length };
  }
  const text = kind === "field" || kind === "auto" ? "" : value;
  const protect = (part: string) => (kind === "literal" ? part.replaceAll("{{", "\\{{") : part);
  const before = protect(text.slice(0, start));
  const after = protect(text.slice(end));
  const ref = fieldReference(source, field.path);
  const context = insertionContext(before);
  if (
    context === "quoted" ||
    (end > start && insertionContext(protect(text.slice(0, end))) === "quoted")
  )
    return;
  const insert = context === "expression" ? ref : `{{${ref}}}`;
  // Одиночное выражение сохраняет исходный тип. У уведомления требуется строка.
  const prefix = stringify && !before && !after ? '{{""}}' : "";
  return {
    kind: "expression" as const,
    source,
    value: prefix + before + insert + after,
    caret: prefix.length + before.length + insert.length,
  };
}

export function previewBinding(
  binding: AutomationInputBinding,
  sources: AutomationNode[],
  outputs: Outputs | undefined,
) {
  if (!outputs?.size || binding.kind === "literal" || binding.kind === "auto") return;
  const fields: Record<string, AutomationValue> = Object.create(null);
  for (const source of sources) {
    const step = outputs.get(source);
    if (step) fields[source.nodeId] = step.value;
  }
  try {
    const value = resolveInputs(
      { preview: binding },
      { id: "preview", fields },
      { nodes: sources },
    ).preview;
    if (value !== undefined) return previewValue(value);
  } catch {
    // Не блокируем ручную правку незаконченного выражения.
  }
}
