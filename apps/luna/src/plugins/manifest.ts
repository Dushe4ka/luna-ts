import { parseFrontmatter } from "@luna/core";
import { PackageManifest, type PluginFormat, type PluginPart } from "@luna/protocol";
import { claude } from "./adapters/claude.ts";
import { codex } from "./adapters/codex.ts";
import {
  checkText,
  invalid,
  type Json,
  json,
  type Layout,
  object,
  PackageSecretError,
  text,
} from "./adapters/common.ts";
import { commandIssue, servers } from "./adapters/mcp.ts";
import { portable } from "./adapters/portable.ts";
import { packagePath, type ReadonlyPackage, skippedPaths } from "./archive.ts";

const manifests = {
  portable: "plugin.json",
  codex: ".codex-plugin/plugin.json",
  claude: ".claude-plugin/plugin.json",
};
export const unchecked = "Совместимость не проверена. Зависимости не указаны.";
export interface Capabilities {
  /** Только погашенные сервером результаты T3 этой сессии и области. */
  probes?: readonly { name: string; url: string; oauth: boolean; tools: readonly string[] }[];
  packages?: readonly string[];
  commands: readonly string[];
  hasCommand?: (name: string) => boolean;
  tools: readonly string[];
}

function hasCommand(available: Capabilities | undefined, name: string) {
  return (
    available?.commands.includes(name) ||
    (/^[\w+-][\w.+-]*$/.test(name) && available?.hasCommand?.(name) === true)
  );
}

function names(value: unknown): string[] {
  if (value === undefined) return [];
  const items = typeof value === "string" ? value.split(/[\s,]+/).filter(Boolean) : value;
  if (
    !Array.isArray(items) ||
    items.length > 128 ||
    items.some((item) => typeof item !== "string" || item.length > 128)
  )
    invalid();
  for (const item of items) checkText(item);
  return items;
}
function skill(tree: ReadonlyPackage, path: string, available?: Capabilities): PluginPart {
  const content = text(tree, path);
  const { meta } = parseFrontmatter(content);
  const { name, description } = meta;
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
    typeof description !== "string" ||
    !description.trim()
  ) {
    return {
      kind: "unsupported",
      name: path.split("/").at(-2) ?? "SKILL.md",
      issue: "Нужны имя и описание навыка в SKILL.md.",
    };
  }
  checkText(name);
  checkText(description);
  const extra = object(meta.metadata) ? meta.metadata : {};
  const deps = meta.dependencies ?? meta.requires ?? extra.dependencies ?? extra.requires;
  const required: Json = object(deps) ? deps : { tools: deps };
  const commands = names(required.commands);
  const tools = [...names(required.tools), ...names(meta["allowed-tools"])];
  const missing = [
    ...names(required.packages).filter((v) => !available?.packages?.includes(v)),
    ...commands.filter((v) => !hasCommand(available, v)),
    ...tools.filter((v) => !available?.tools.includes(v)),
  ];
  const issue = missing.length
    ? (available ? "Не найдены зависимости: " : "Требуется проверка: ") + missing.join(", ")
    : undefined;
  return {
    kind: "skill",
    name,
    description,
    path,
    ...(issue ? { issue: issue.slice(0, 2048) } : {}),
    ...(available?.probes?.length
      ? {
          requiresParts: [
            ...new Set(
              tools.flatMap((tool) => {
                const source = available.probes?.find((p) => p.tools.includes(tool));
                return source ? ["mcp:" + source.name] : [];
              }),
            ),
          ],
        }
      : {}),
  };
}

/** Проверяем точные имена пакетов отдельно от команд и инструментов. */
export function packageDependencies(tree: ReadonlyPackage, format: PluginFormat) {
  if (format === "skill" || format === "mcp" || !tree.has(manifests[format])) return [];
  const deps = json(tree, manifests[format]).dependencies;
  return names(object(deps) ? (deps.packages ?? deps.plugins ?? invalid()) : deps);
}

/** Повторная диагностика сохраняет выбранное подмножество и ограничения адаптера. */
export function checkDependencies(
  tree: ReadonlyPackage,
  manifest: PackageManifest,
  available: Capabilities,
): PackageManifest {
  const checked = inspect(tree, manifest.format, available);
  return {
    ...manifest,
    parts: manifest.parts.map((part) => {
      const found = checked.parts.find(
        (p) =>
          p.kind === part.kind &&
          p.name === part.name &&
          p.path === part.path &&
          JSON.stringify(p.server) === JSON.stringify(part.server),
      );
      return found ?? part;
    }),
  };
}

function detect(tree: ReadonlyPackage, hint?: PluginFormat): PluginFormat[] {
  const formats: PluginFormat[] = [];
  for (const format of ["portable", "codex", "claude"] as const)
    if (tree.has(manifests[format])) formats.push(format);
  if (!formats.length && tree.has(".app.json")) formats.push("codex");
  if (hint === "claude" && !formats.includes("claude")) formats.push("claude");
  if (formats.length) return formats;
  if (tree.has("SKILL.md")) return ["skill"];
  if (
    tree.has("mcp.json") ||
    tree.has(".mcp.json") ||
    (tree.size === 1 && [...tree.keys()][0]?.toLowerCase().endsWith(".json"))
  )
    return ["mcp"];
  return invalid();
}

function layoutFor(tree: ReadonlyPackage, format: PluginFormat, doc: Json): Layout {
  switch (format) {
    case "portable":
      return portable(tree, doc);
    case "codex":
      return codex(tree, doc);
    case "claude":
      return claude(tree, doc);
    case "skill":
      return { skills: [], mcp: [] };
    case "mcp":
      return {
        skills: [],
        mcp: [
          tree.has("mcp.json")
            ? "mcp.json"
            : tree.has(".mcp.json")
              ? ".mcp.json"
              : (tree.keys().next().value ?? invalid()),
        ],
      };
  }
}

function inspect(
  tree: ReadonlyPackage,
  format: PluginFormat,
  available?: Capabilities,
): PackageManifest {
  const file = format === "skill" || format === "mcp" ? undefined : manifests[format];
  const doc = file && tree.has(file) ? json(tree, file) : {};
  if (file && tree.has(file) && typeof doc.name !== "string") invalid();
  if (doc.version === null || doc.description === null) invalid();
  const layout = layoutFor(tree, format, doc);
  const parts: PluginPart[] = [];
  const issues: string[] = [];
  if (layout.blocked) issues.push(layout.blocked);
  else {
    const unsupported = new Set(layout.unsupported);
    for (const item of [
      "commands",
      "agents",
      "hooks",
      "lspServers",
      "widgets",
      "modules",
      "scripts",
      "native",
      "extensions",
    ]) {
      if (
        Object.hasOwn(doc, item) ||
        [...tree.keys()].some((path) => path.startsWith(`${item}/`) || path === `${item}.json`)
      )
        unsupported.add(item);
    }
    if (unsupported.size > 256) invalid();
    for (const name of unsupported) {
      checkText(name);
      parts.push({ kind: "unsupported", name, issue: "Этот компонент не поддерживается в Luna." });
    }

    const paths = new Set<string>();
    if (format === "skill") paths.add("SKILL.md");
    for (const root of new Set(layout.skills)) {
      for (const path of tree.keys()) {
        if (
          (path === root && path.endsWith("/SKILL.md")) ||
          (path.startsWith(`${root}/`) && path.endsWith("/SKILL.md"))
        ) {
          const nested = path.slice(root.length + 1);
          if (format === "portable" && nested.split("/").length > 2) continue;
          paths.add(path);
        }
      }
    }
    const mcp = servers(tree, layout, format === "claude");
    const verified = available?.probes?.filter((probe) =>
      mcp.some(
        (part) =>
          !part.issue &&
          part.kind === "mcp" &&
          part.name === probe.name &&
          part.server?.type === "http" &&
          part.server.url === probe.url &&
          !Object.keys(part.server.headers ?? {}).length &&
          !!part.server.oauth === probe.oauth,
      ),
    );
    const capabilities =
      available && verified?.length
        ? {
            ...available,
            probes: verified,
            tools: [...available.tools, ...verified.flatMap((p) => p.tools)],
          }
        : available;
    const dependencies = packageDependencies(tree, format);
    const missing = dependencies.filter((name) => !available?.packages?.includes(name));
    for (const path of [...paths].sort()) {
      if (parts.length >= 256) invalid();
      const part = skill(tree, path);
      // В T9 part.issue блокирует привязку, отсутствие декларации не означает запрет.
      if (part.kind === "skill" && !part.issue) issues.push(`Навык «${part.name}». ${unchecked}`);
      parts.push(
        available && part.kind === "skill" && part.issue ? skill(tree, path, capabilities) : part,
      );
    }
    parts.push(...mcp);
    for (const part of parts) {
      if (part.kind === "unsupported") continue;
      if (available && part.server?.command)
        part.issue = commandIssue(
          tree,
          part.server.command,
          hasCommand(available, part.server.command),
        );
      if (missing.length)
        part.issue = [part.issue, `Требуются пакеты: ${missing.join(", ")}`]
          .filter(Boolean)
          .join(" ")
          .slice(0, 2048);
    }
    if (layout.apps) {
      const issue = parts.some((p) => p.kind === "mcp")
        ? "OpenAI Apps не переносится. MCP требует отдельного подключения."
        : "Нужен адрес MCP от поставщика.";
      parts.push({ kind: "unsupported", name: "OpenAI Apps", issue });
      issues.push(issue);
    }
  }
  const ids = new Set<string>();
  for (const part of parts) {
    if (part.kind === "unsupported") continue;
    const id = `${part.kind}:${part.name.toLowerCase()}`;
    if (ids.has(id)) invalid();
    ids.add(id);
  }
  const first = parts.find((p) => p.kind !== "unsupported");
  const result = PackageManifest.safeParse({
    format,
    name: doc.name ?? first?.name ?? format,
    description: doc.description ?? (format === "skill" ? first?.description : undefined) ?? "",
    version: doc.version ?? "local",
    parts,
    issues: issues.slice(0, 254),
  });
  return result.success ? result.data : invalid();
}

function signature(manifest: PackageManifest) {
  return JSON.stringify([
    manifest.name,
    manifest.version,
    manifest.parts
      .filter((p) => p.kind !== "unsupported")
      .map((p) => JSON.stringify([p.name, p.server, p.path, p.issue]))
      .sort(),
  ]);
}

export function inspectPackage(
  tree: ReadonlyPackage,
  hint?: PluginFormat,
  available?: Capabilities,
): PackageManifest {
  if (tree.size > 4096) invalid();
  for (const path of tree.keys()) if (packagePath(path) !== path) invalid();
  const formats = detect(tree, hint);
  const selected = hint ?? formats[0] ?? invalid();
  if (!formats.includes(selected)) invalid();
  const variants = formats.map((format) => {
    try {
      return inspect(tree, format, available);
    } catch (error) {
      if (error instanceof PackageSecretError || hint === format || formats.length === 1)
        throw error;
      return undefined;
    }
  });
  const result =
    variants.find((m) => m?.format === selected) ??
    variants.find((m) => m !== undefined) ??
    invalid();
  const key = signature(result);
  if (variants.some((other) => !other || signature(other) !== key)) {
    if (!hint) result.parts = [];
    result.issues.push(
      hint
        ? `Форматы расходятся. Выбран ${hint}.`
        : `Форматы расходятся. Выберите формат: ${formats.join(", ")}`,
    );
  }
  const skipped = skippedPaths(tree);
  if (skipped.length)
    result.issues.push(
      `Пропущено файлов и папок: ${skipped.length}. ${skipped.join(", ")}`.slice(0, 2048),
    );
  return result;
}
