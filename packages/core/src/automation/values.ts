import {
  AutomationFileRef,
  type AutomationItem,
  type AutomationPort,
  AutomationRecipientRef,
  AutomationValue as Value,
} from "@luna/protocol";

export interface Diagnostic {
  code: "missing" | "ambiguous" | "syntax" | "type" | "limit";
}

/** Ошибка содержит только код, без текста выражения и данных шага. */
export class AutomationExpressionError extends Error {
  constructor(readonly code: Diagnostic["code"]) {
    super(code);
  }
}

export function fail(code: Diagnostic["code"]): never {
  throw new AutomationExpressionError(code);
}

export function checkKey(key: string): void {
  if (key === "__proto__" || key === "constructor" || key === "prototype") fail("syntax");
}

export function own<T>(
  record: Readonly<Record<string, T>> | readonly T[],
  key: string,
): T | undefined {
  checkKey(key);
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor && !("value" in descriptor)) fail("type");
  return descriptor?.value;
}

export function finite(value: Value): number {
  if (typeof value !== "number" || !Number.isFinite(value)) fail("type");
  return value;
}

export function bool(value: Value): boolean {
  if (typeof value !== "boolean") fail("type");
  return value;
}

export function stringValue(value: Value): string {
  if (typeof value !== "string") fail("type");
  if (value.length > 65536) fail("limit");
  return value;
}

/** Только ISO с явным смещением. Date.parse сам нормализует, например, 30 февраля. */
export function timestamp(value: Value): number {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    )
  )
    return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return NaN;
  const day = value.slice(0, 10);
  if (new Date(day).toISOString().slice(0, 10) !== day) return NaN;
  return time;
}

/** У дат сравниваем моменты времени. Без описания порта распознаём пару ISO-дат. */
export function comparisonTimes(
  a: string,
  b: string,
  leftType?: AutomationPort["type"],
  rightType?: AutomationPort["type"],
): [number, number] | undefined {
  const date = leftType === "date" || rightType === "date";
  if (!date && (leftType === "string" || rightType === "string")) return;
  const left = timestamp(a),
    right = timestamp(b);
  if (Number.isFinite(left) && Number.isFinite(right)) return [left, right];
  if (date) fail("type");
}

function opaque(value: Record<string, Value>): boolean {
  const tag = own(value, "kind");
  if (tag === "file") {
    if (!AutomationFileRef.safeParse(value).success) fail("type");
    return true;
  }
  if (tag === "recipient") {
    if (!AutomationRecipientRef.safeParse(value).success) fail("type");
    return true;
  }
  return false;
}

/** Результаты шагов лежат в fields по стабильному ID. undefined означает отсутствие. */
export function readField(
  item: AutomationItem,
  nodeId: string,
  path: readonly string[],
  port?: AutomationPort,
): Value | undefined {
  let value = own(item.fields, nodeId);
  for (const [index, key] of path.entries()) {
    if (value === undefined) return undefined;
    if (value === null || typeof value !== "object") fail("type");
    if (Array.isArray(value)) {
      if (!/^(0|[1-9]\d*)$/.test(key)) fail("type");
      value = own<Value>(value, key);
    } else {
      if (opaque(value)) fail("type");
      value = own<Value>(value, key);
    }
    if (index === 0 && port && value !== undefined && !accepts(port, value)) fail("type");
  }
  if (typeof value === "number") finite(value);
  if (value && typeof value === "object" && !Array.isArray(value)) opaque(value);
  return value;
}

function plainObject(value: Value): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !opaque(value);
}

export function accepts(port: AutomationPort, value: Value): boolean {
  if (value === null) return !!port.nullable || port.type === "null";
  if (port.multiple) {
    const single = { ...port, multiple: false };
    return Array.isArray(value) && value.every((v) => accepts(single, v));
  }
  switch (port.type) {
    case "any":
      return true;
    case "file":
      return AutomationFileRef.safeParse(value).success;
    case "date":
      return Number.isFinite(timestamp(value));
    case "list":
      return Array.isArray(value);
    case "table":
      return Array.isArray(value) && value.every(plainObject);
    case "object":
      return plainObject(value);
    case "number":
      return Number.isFinite(value);
    case "string":
    case "boolean":
      return typeof value === port.type;
    case "null":
    case "flow":
      return false;
  }
}

export function checked(value: Value, port?: AutomationPort): Value {
  if (!Value.safeParse(value).success || (port && !accepts(port, value))) fail("type");
  return value;
}
