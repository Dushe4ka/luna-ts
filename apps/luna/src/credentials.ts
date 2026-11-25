import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LunaError } from "@luna/core";
import { parse, TomlError } from "smol-toml";
import { isPresetName, PRESETS } from "./presets.ts";

/** Ключ провайдера: переменная окружения, затем `credentials.toml` (формат Python-версии). */
export function loadApiKey(
  provider: string,
  env: Record<string, string | undefined>,
  configDir: string,
): string | null {
  const envVar = isPresetName(provider) ? PRESETS[provider].envVar : null;
  const fromEnv = envVar ? env[envVar] : undefined;
  if (fromEnv) return fromEnv;
  let text: string;
  try {
    text = readFileSync(join(configDir, "credentials.toml"), "utf8");
  } catch {
    return null;
  }
  const path = join(configDir, "credentials.toml");
  let table: Record<string, unknown>;
  try {
    table = parse(text);
  } catch (err) {
    // Сообщение и фрагмент кода TomlError могут содержать часть ключа — только файл и строка.
    const line = err instanceof TomlError ? ` at line ${err.line}` : "";
    throw new LunaError(`invalid TOML in ${path}${line}`);
  }
  const section = table[provider];
  if (typeof section !== "object" || section === null) return null;
  const key = (section as Record<string, unknown>).api_key;
  return typeof key === "string" && key ? key : null;
}
