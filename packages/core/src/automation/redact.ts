import type { AutomationValue } from "@luna/protocol";

const sensitive =
  /authorization|cookie|password|passwd|secret|api[-_]?key|private[-_]?key|credential|token|headers|^__proto__$/i;
const credential =
  /(?:bearer|basic)\s+\S+|(?:password|secret|token|api[-_]?key|authorization)\s*["']?\s*[:=]|sk-[\w-]{8,}|\d{6,}:[\w-]{20,}|:\/\/[^/\s]+:[^/\s]*@|-----BEGIN .*PRIVATE KEY|eyJ[\w-]+\.[\w-]+\.[\w-]+/i;

/** Never truncate before screening for inline credentials. */
export function redactAutomation(value: unknown, sample = false): AutomationValue {
  let left = sample ? 128 : Infinity;
  function visit(v: unknown, depth: number): AutomationValue {
    if (depth > 64 || --left < 0) return null;
    if (typeof v === "string")
      return credential.test(v) ? "[redacted]" : sample ? v.slice(0, 512) : v;
    if (typeof v === "boolean" || typeof v === "number") return v;
    if (!v || typeof v !== "object") return null;
    if (Array.isArray(v)) return v.slice(0, left).map((child) => visit(child, depth + 1));
    const out: Record<string, AutomationValue> = {};
    for (const [key, child] of Object.entries(v)) {
      if (left <= 0) break;
      if (!sensitive.test(key) && !credential.test(key) && (!sample || key.length <= 256))
        out[key] = visit(child, depth + 1);
    }
    return out;
  }
  return visit(value, 0);
}
