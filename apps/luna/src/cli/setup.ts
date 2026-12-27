/** Первый запуск и повторное редактирование профиля без доверия к текущей папке. */
import type { CliDeps } from "../cli.ts";
import { configPath, type LunaConfig } from "../config/config.ts";
import { checkApiKey, LunaConfigError } from "../config/credentials.ts";
import { fallbackModels } from "../config/model-discovery.ts";
import { DEFAULT_PROVIDER, modelBase } from "../config/providers.ts";
import { setupTelegram } from "./channels.ts";
import { SecretInterrupted } from "./secret.ts";
import { Connection, profile, ready, type Selection, serverUrl } from "./setup-profile.ts";
import { type Ask, type Choice, channelsAllowed, terminal, translate, wizard } from "./wizard.ts";

type T = ReturnType<typeof translate>;
type Result = { action: "save" | "open"; selection: Selection } | null;
const usage = "usage: luna setup [--json]\n";

async function chooseProvider(d: Connection, ask: Ask, t: T) {
  const options: Choice[] = Object.keys(d.registry)
    .filter((name) => name !== "openai_chat")
    .map((name) => [name, name === "openai" ? "OpenAI" : name]);
  options.push(["+", t("Добавить свой сервер", "Add a server")]);
  const selected = await ask({
    title: t("Провайдер", "Provider"),
    input: "search",
    rows: options,
    focus: d.spec === d.custom ? "+" : d.spec.key === "openai_chat" ? "openai" : d.spec.key,
    hint: t("Начните печатать для поиска.", "Type to search."),
  });
  if (!selected) return;
  if (selected === "+") {
    d.select(d.custom);
    return;
  }
  const provider =
    selected === "openai"
      ? await ask({
          title: "OpenAI",
          rows: [
            ["openai", "Responses"],
            ["openai_chat", "Chat Completions"],
          ],
          focus: d.spec.key,
        })
      : selected;
  const spec = provider && Object.hasOwn(d.registry, provider) ? d.registry[provider] : null;
  if (spec) d.select(spec);
}

async function edit(d: Connection, ask: Ask, t: T): Promise<Result> {
  const { env } = d.deps;
  let focus = d.spec === d.custom ? "url" : d.needsKey ? "key" : "model";
  let message = "";
  let error = d.repair
    ? t(
        "Выберите замену неизвестному провайдеру.",
        "Choose a replacement for the unknown provider.",
      )
    : "";
  const online = channelsAllowed(env, d.config.offline);
  for (;;) {
    const spec = d.spec;
    const fresh = spec === d.custom;
    const endpoint = modelBase(spec, env);
    const named = fresh ? t("Свой сервер", "Custom server") : spec.key;
    const keyFromEnv = !!(spec.envVar && env[spec.envVar]);
    const label = d.key
      ? t("введён", "entered")
      : keyFromEnv
        ? t("из окружения", "environment")
        : d.stored
          ? t("сохранён", "saved")
          : fresh
            ? t("необязателен", "optional")
            : t("нужен ключ", "required");
    const field = (label: string, value: string): string => `${label.padEnd(13)}${value}`;
    const rows: Choice[] = [["provider", field(t("Провайдер", "Provider"), named)]];
    if (fresh)
      rows.push(["url", field("Base URL", spec.baseUrl || t("введите адрес", "enter address"))]);
    rows.push(["model", field(t("Модель", "Model"), d.model || t("введите ID", "enter ID"))]);
    if (spec.envVar && !keyFromEnv) rows.push(["key", field(t("Ключ API", "API key"), label)]);
    rows.push(
      ["open", t("Открыть TUI", "Open TUI")],
      ["save", t("Сохранить и выйти", "Save and exit")],
    );
    if (spec.api !== "gigachat")
      rows.push(["list", t("Получить модели сервера", "Fetch server models")]);
    if (spec.api === "openai_chat")
      rows.push(["test", t("Тест модели · возможна оплата", "Test model · charges may apply")]);
    if (online) rows.push(["telegram", "Telegram"]);
    const action = await ask({
      title: t("Подключение модели", "Model connection"),
      rows,
      focus,
      error,
      hint:
        message ||
        (endpoint && !fresh
          ? `${t("Сервер", "Server")}  ${endpoint}`
          : t(
              "Изменения сохранятся при открытии TUI или выходе через «Сохранить».",
              "Open TUI or save to apply changes.",
            )),
    });
    if (!action) return null;
    error = "";
    message = "";
    focus = action;
    if (action === "provider") {
      await chooseProvider(d, ask, t);
      focus = d.spec === d.custom ? "url" : "model";
    } else if (action === "url" && fresh) {
      const value = await ask({
        title: "Base URL",
        input: "text",
        hint: t(
          "Адрес совместимого API, например http://localhost:8080/v1",
          "Compatible API, e.g. http://localhost:8080/v1",
        ),
      });
      if (value === null) continue;
      const url = serverUrl(value);
      if (!url) {
        error = t(
          "Укажите HTTP(S) без пароля и параметров.",
          "Enter HTTP(S) without credentials or query parameters.",
        );
        continue;
      }
      if (url !== spec.baseUrl) d.clear();
      spec.baseUrl = url;
      focus = "model";
    } else if (action === "key" && spec.envVar && !keyFromEnv) {
      const value = await ask({
        title: t("Ключ API", "API key"),
        input: "secret",
        hint: `${named} · ${endpoint ?? ""}\n${t("Скрытый ввод. Ключ хранится в credentials.toml.", "Hidden input. Stored in credentials.toml.")}`,
      });
      if (value === null) continue;
      d.clear();
      try {
        if (value || d.needsKey) d.key = checkApiKey(value);
        focus = "open";
      } catch {
        error = t("Введите ключ без пробелов.", "Enter a key without spaces.");
      }
    } else if (action === "model") {
      const live = d.models?.length ? d.models : null;
      const models = live ?? fallbackModels(spec.key, spec, d.model);
      const value = await ask({
        title: live ? t("Ответ сервера", "Server models") : t("Из каталога", "From catalog"),
        rows: models.map((id) => [id, id]),
        focus: d.model,
        input: "model",
        hint: t(
          "Поиск или ручной ID. Enter выбирает выделенную строку.",
          "Search or enter a model ID. Enter selects the highlighted row.",
        ),
      });
      if (value) {
        d.model = value;
        if (live && !live.includes(value))
          message = t(
            "ID отсутствует в ответе. Можно проверить подключение.",
            "ID missing from response. You can test the connection.",
          );
        focus = d.needsKey ? "key" : "open";
      }
    } else if (action === "telegram" && online) {
      try {
        const status = await setupTelegram(await d.local(), ask, t);
        if (status && (status.error || status.state !== "connected"))
          error = t("Проверьте канал через luna channels status.", "Run luna channels status.");
      } catch (err) {
        if (err instanceof SecretInterrupted) throw err;
        error = t(
          "Не удалось настроить Telegram. Можно открыть чат.",
          "Telegram setup failed. You can still open chat.",
        );
      }
    } else if (["open", "save", "list", "test"].includes(action)) {
      if (fresh && !spec.baseUrl) {
        focus = "url";
        error = t("Введите адрес сервера.", "Enter a server address.");
      } else if (action !== "list" && !d.model) {
        focus = "model";
        error = t("Введите ID модели.", "Enter a model ID.");
      } else if (d.needsKey) {
        focus = "key";
        error = t("Введите ключ для этого провайдера.", "Enter the provider key.");
      } else if (action === "open" || action === "save") {
        try {
          return { action, selection: await d.save() };
        } catch {
          error =
            spec.key === "yandex" && !env.YANDEX_FOLDER_ID
              ? "Yandex · YANDEX_FOLDER_ID"
              : t(
                  "Проверьте адрес, политику сети и локальный сервер Luna.",
                  "Check the address, network policy and local Luna server.",
                );
          focus = fresh ? "url" : "provider";
        }
      } else {
        const ok = await d.request(action === "test").catch(() => false);
        focus =
          action === "list"
            ? "model"
            : ok
              ? "open"
              : fresh
                ? "url"
                : spec.envVar && !keyFromEnv
                  ? "key"
                  : "model";
        if (!ok)
          error = t(
            "Проверьте адрес и ключ. ID модели можно ввести вручную.",
            "Check the address and key. You may enter an ID manually.",
          );
        else
          message =
            action === "test"
              ? t("Модель ответила.", "Model responded.")
              : t(
                  "Откройте «Модель», чтобы выбрать ID из ответа сервера.",
                  "Open Model to select a server ID.",
                );
      }
    }
  }
}

export async function configure(deps: CliDeps, initial?: LunaConfig): Promise<Result> {
  let config = initial;
  let repair = false;
  while (!config) {
    try {
      config = profile(deps.env);
    } catch (err) {
      if (err instanceof LunaConfigError && err.message.startsWith("Unknown provider")) {
        config = profile(deps.env, DEFAULT_PROVIDER);
        repair = true;
        break;
      }
      const retry = await wizard(deps, "auto", "", (ask) =>
        ask({
          title: "config.toml",
          error: `Исправьте настройки в ${configPath(deps.env)}`,
          rows: [
            ["retry", "Прочитать заново"],
            ["cancel", "Отмена"],
          ],
        }),
      );
      if (retry !== "retry") return null;
    }
  }
  const draft = new Connection(deps, config, repair);
  try {
    return await wizard(deps, config.theme, config.language, (ask) =>
      edit(draft, ask, translate(deps.env, config.language)),
    );
  } finally {
    await draft.close();
  }
}

export async function runSetup(argv: string[], deps: CliDeps): Promise<number> {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0] ?? "")) {
    deps.out(usage);
    return 0;
  }
  if (argv.length > 1 || (argv.length && argv[0] !== "--json")) {
    deps.err(usage);
    return 2;
  }
  if (argv[0] === "--json" || !terminal(deps)) {
    let state = "invalid";
    try {
      state = ready(profile(deps.env), deps.env) ? "ready" : "setup";
    } catch {
      /* Без деталей конфига. */
    }
    deps.out(`${JSON.stringify({ state })}\n`);
    if (!argv.length) {
      deps.err("luna setup: нужен терминал. Для статуса используйте --json.\n");
      return 2;
    }
    return 0;
  }
  const result = await configure(deps);
  if (!result) return 130;
  if (result.action === "save") return 0;
  const { runTui } = await import("../tui/run.tsx");
  return runTui([], deps, usage, result.selection);
}
