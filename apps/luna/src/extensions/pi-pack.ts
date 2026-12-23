/** Опциональный пакет рядом со встроенным Windows CLI. Из проекта код не загружается. */
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_SKILL, type McpServerSpec, parseFrontmatter, readTextBounded } from "@luna/core";
import { isCompiled } from "../server/executable.ts";
import { discoverPiEnv } from "./pi-discovery.ts";

type Env = Record<string, string | undefined>;
export interface Service {
  name: string;
  title: string;
  description: string;
  prefix: string;
  ping: string;
  url: string;
}
function readService(root: string): Service | null {
  try {
    if (readTextBounded(join(root, "edition.txt"), 128).trim() !== "closed") return null;
    const item = JSON.parse(readTextBounded(join(root, "service.json"), 8192));
    if (
      !/^[a-z][a-z0-9_]{0,31}$/.test(item.name) ||
      item.prefix !== `${item.name.toUpperCase()}_` ||
      item.ping !== `${item.name}_ping` ||
      typeof item.title !== "string" ||
      typeof item.description !== "string" ||
      typeof item.url !== "string" ||
      !item.url.startsWith("https://") ||
      !existsSync(join(root, `${item.name}-mcp`, "server.py"))
    )
      return null;
    return item;
  } catch {
    return null;
  }
}
const servers = [
  {
    name: "wireshark",
    title: "Wireshark · анализ файлов",
    description:
      "Исходный MCP из PI. Для анализа PCAP нужен установленный TShark. Профиль analysis.",
  },
  {
    name: "ida",
    title: "IDA Pro · idalib",
    description: "Исходный MCP из PI. Нужны локальная IDA Pro 9.x с idalib и действующая лицензия.",
  },
];
export function readPiPack(root: string) {
  if (!existsSync(join(root, "inventory.json")) || !existsSync(join(root, "python", "python.exe")))
    return null;
  const skills = [];
  for (const group of ["common", "ida", "wireshark"]) {
    const base = join(root, "skills", group);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-z0-9_-]+$/.test(entry.name)) continue;
      const path = join(base, entry.name);
      try {
        const { meta, body } = parseFrontmatter(
          readTextBounded(join(path, "SKILL.md"), MAX_SKILL).replace(/^\uFEFF/, ""),
        );
        if (meta.name !== entry.name || typeof meta.description !== "string") continue;
        skills.push({
          name: entry.name,
          title: entry.name,
          description: meta.description,
          body,
          path,
        });
      } catch {
        /* Повреждение одного файла не должно блокировать запуск. */
      }
    }
  }
  const service = readService(root);
  return {
    root,
    skills,
    service,
    servers: service
      ? [{ name: service.name, title: service.title, description: service.description }, ...servers]
      : servers,
  };
}

/** Контекст для относительных путей в инструкциях. Сами файлы скилов остаются как в PI. */
export function piSkillContext(root: string, path: string) {
  const slash = (s: string) => s.replaceAll("\\", "/");
  return `Skill directory: ${JSON.stringify(slash(path))}. Bundled Python: ${JSON.stringify(slash(join(root, "python", "python.exe")))}.`;
}

const piRoot =
  process.platform === "win32" && isCompiled() ? join(dirname(process.execPath), "pi") : null;
export const piPack = piRoot ? readPiPack(piRoot) : null;

// Неизвестный маркер ограничивает доступ, но не даёт исключений закрытой поставки.
export function piEdition(root = piRoot) {
  if (!root || !existsSync(root)) return "public";
  try {
    const edition = readTextBounded(join(root, "edition.txt"), 128).trim();
    return edition === "public" || edition === "closed" ? edition : "unknown";
  } catch {
    return "unknown";
  }
}

export function closedEdition(root = piRoot) {
  return piEdition(root) !== "public";
}

const origins = new WeakMap<object, string>();
export function piOrigin(spec: object) {
  return origins.get(spec);
}

const serviceKeys = [
  "BASE_URL",
  "TOKEN",
  "COOKIE",
  "USER",
  "PASSWORD",
  "SESSION_FILE",
  "TIMEOUT",
  "VERIFY_SSL",
  "CA_BUNDLE",
];
export function piSpec(
  root: string,
  name: string,
  parent: Env,
  settings: Env = {},
  service: Service | null = piPack?.service ?? null,
): McpServerSpec {
  const spec = buildSpec(root, name, parent, settings, service);
  Object.freeze(spec.args);
  Object.freeze(spec.env);
  origins.set(spec, name);
  return Object.freeze(spec);
}

function buildSpec(
  root: string,
  name: string,
  parent: Env,
  settings: Env,
  service: Service | null,
): McpServerSpec {
  const command = join(root, "python", "python.exe");
  const args = ["-E", "-s", "-X", "utf8"];
  const clean = { PYTHONHOME: "", PYTHONPATH: "", PYTHONNOUSERSITE: "1" };
  const env: Record<string, string> = {};
  const copy = (keys: string[]) => {
    for (const key of keys) {
      const value = settings[key] ?? parent[key];
      if (value !== undefined) env[key] = value;
    }
  };
  if (name === service?.name) {
    copy(serviceKeys.map((key) => service.prefix + key));
    return {
      command,
      cwd: root,
      args: [...args, join(root, `${name}-mcp`, "server.py")],
      env,
      timeout: 600,
    };
  }
  if (name !== "wireshark" && name !== "ida") throw Error("Unknown PI server");
  const paths = discoverPiEnv(name, parent, settings);
  if (name === "wireshark") {
    return {
      command,
      cwd: root,
      args: [...args, "-m", "wireshark_mcp", "serve", "--profile", "analysis"],
      env: { ...clean, WIRESHARK_MCP_MAX_RESULT_CHARS: "16000", ...paths },
      timeout: 600,
    };
  }
  return {
    command,
    cwd: root,
    args: [...args, "-m", "ida_pro_mcp.idalib_supervisor", "--stdio"],
    env: { ...clean, ...paths },
    timeout: 900,
  };
}
