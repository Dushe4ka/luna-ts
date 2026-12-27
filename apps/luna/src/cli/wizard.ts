/** Общий ввод для первого запуска и локального управления каналом. */
import { LunaClient } from "@luna/client";
import { directFetch } from "@luna/core";
import { type CliDeps, defaultConnect, type ServerAddress } from "../cli.ts";
import { userOffline } from "../config/config.ts";
import { LOCAL_HOSTS } from "../noproxy.ts";
import { resolvePluginPolicy } from "../plugins/policy.ts";
import { isCompiled } from "../server/executable.ts";
import { SecretInterrupted } from "./secret.ts";

export type Choice = [value: string, label: string];

export interface Page {
  title: string;
  hint?: string;
  error?: string;
  rows?: Choice[];
  focus?: string;
  input?: "secret" | "text" | "search" | "model";
}

export type Ask = (page: Page) => Promise<string | null>;

export function channelsAllowed(env: CliDeps["env"], offline = userOffline(env)): boolean {
  const policy = resolvePluginPolicy({ env, offline });
  return policy.mode === "online" && !policy.targets;
}

export function terminal(deps: CliDeps): boolean {
  return deps.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

// Мастер и следующий за ним чат могут открывать разные соединения за один запуск.
const serviceAttempted = new WeakSet<CliDeps>();
const messages = new WeakMap<CliDeps, string[]>();

/** Регистрация только из интерактивного бинарника. --auto повторно проверяет отказ под lock. */
export async function interactiveServer(deps: CliDeps): Promise<ServerAddress> {
  const print = (text: string) => {
    const pending = messages.get(deps);
    if (pending) pending.push(text);
    else deps.err(text);
  };
  if (
    isCompiled() &&
    !deps.connect &&
    deps.env === process.env &&
    process.env.NODE_ENV !== "test" &&
    terminal(deps) &&
    !serviceAttempted.has(deps)
  ) {
    serviceAttempted.add(deps);
    const { readService } = await import("../service/state.ts");
    if (readService(deps.env) === null) {
      const { serviceCommand } = await import("../service/index.ts");
      await serviceCommand(["install", "--auto"], { env: deps.env, out: print, err: print });
    }
  }
  return (deps.connect ?? defaultConnect)(deps.env, (text) => print(`${text}\n`));
}

export async function localClient(deps: CliDeps): Promise<LunaClient> {
  return clientAt(deps, await interactiveServer(deps));
}

/** Профиль и ключи принадлежат только локальному процессу. Никогда не следуем редиректу. */
export function clientAt(deps: CliDeps, server: ServerAddress): LunaClient {
  const url = new URL(server.url);
  if (
    url.protocol !== "http:" ||
    !LOCAL_HOSTS.includes(url.hostname) ||
    url.href !== `${url.origin}/`
  ) {
    throw new Error("Нужен локальный сервер Luna.");
  }
  return new LunaClient({
    baseUrl: url.origin,
    token: server.token,
    fetch: (input, init) => directFetch(deps.fetch ?? fetch, input, init),
  });
}

export function translate(env: CliDeps["env"], language = "") {
  const english = /^(en\b|en_|english)/i.test(
    language || env.LC_ALL || env.LC_MESSAGES || env.LANG || "",
  );
  return (ru: string, en: string) => (english ? en : ru);
}

/** Сценарный ввод без терминала в тестах. Секреты не попадают в обычный вопрос. */
function scripted(deps: CliDeps): Ask {
  return async (page) => {
    const read = page.input === "secret" ? deps.readSecret : deps.ask;
    if (!read) throw new SecretInterrupted();
    const prompt = [
      page.title,
      page.error,
      page.hint,
      ...(page.rows?.map(([key, text]) => `[${key}] ${text}`) ?? []),
    ]
      .filter(Boolean)
      .join("\n");
    const answer = await read(`${prompt}\n> `).catch(() => {
      throw new SecretInterrupted();
    });
    if (answer === "\u001b" || answer === "/cancel") return null;
    if (page.input === "text" || page.input === "secret" || page.input === "model")
      return answer.trim();
    return answer.trim() || page.focus || page.rows?.[0]?.[0] || null;
  };
}

/** До первого вопроса не загружает ни React, ни нативный рендерер. */
export async function wizard<T>(
  deps: CliDeps,
  theme: string,
  language: string,
  run: (ask: Ask) => Promise<T>,
): Promise<T> {
  if (deps.ask) return run(scripted(deps));
  const { renderWizard } = await import("../tui/setup.tsx");
  const pending: string[] = [];
  messages.set(deps, pending);
  try {
    return await renderWizard(deps, theme, translate(deps.env, language), run);
  } finally {
    messages.delete(deps);
    for (const text of pending) deps.err(text);
  }
}
