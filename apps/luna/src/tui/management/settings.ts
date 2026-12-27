import type { ProviderEntry, Settings } from "@luna/protocol";
import { ACCESS_LABELS } from "../../access.ts";
import { fallbackModels } from "../../config/model-discovery.ts";
import { PROVIDERS } from "../../config/providers.ts";
import { isLocalUrl } from "../../config/url.ts";
import { type Host, type Option, UserIssue } from "./host.ts";

function urlOf(raw: string): URL | null {
  const parsed = URL.parse(raw);
  if (
    !parsed ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    /\s/.test(raw)
  )
    return null;
  return parsed;
}

async function addProvider(h: Host, settings: Settings) {
  const name = await h.input(
    "Имя нового подключения",
    "",
    "Латинские строчные буквы, цифры, - и _",
  );
  if (!name) return;
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || settings.providers.some((p) => p.name === name)) {
    throw new UserIssue("Выберите свободное имя. Новый адрес требует отдельного подключения.");
  }
  const address = await h.input(
    "Base URL сервера",
    "",
    "Без логина, пароля, ключа и параметров запроса",
  );
  if (!address) return;
  if (!urlOf(address)) throw new UserIssue("Нужен адрес HTTP или HTTPS без данных авторизации.");
  const model = await h.input("ID модели");
  if (!model) return;
  if (
    !(await h.review(
      "Добавить подключение?",
      `${name} · ${model}\n${address}\nЗапрос к модели не отправляется.`,
      "Добавить",
    ))
  )
    return;
  await h.client.patchSettings({ custom: { name, base_url: address, default_model: model } });
  h.notice("Сервер добавлен. Выберите его в /settings для ввода ключа или смены модели.");
}

async function selectProvider(h: Host, settings: Settings) {
  const restricted = h.closed || h.offline || settings.offline;
  const providers = settings.providers.filter(
    (p) => !restricted || p.kind === "custom" || isLocalUrl(p.base_url ?? ""),
  );
  const grouped =
    providers.some((p) => p.name === "openai") && providers.some((p) => p.name === "openai_chat");
  const rows: Option[] = providers
    .filter((p) => !grouped || p.name !== "openai_chat")
    .map((p) => [
      p.name,
      grouped && p.name === "openai"
        ? "OpenAI · Responses / Chat Completions"
        : `${p.name}${p.name === settings.provider ? " · выбран" : ""}${p.has_key ? " · есть ключ" : ""}`,
    ]);
  if (!rows.length) throw new UserIssue("Добавьте внутренний сервер в /settings.");
  let name = await h.pick("Подключения", rows, settings.provider);
  if (name === "openai" && grouped)
    name = await h.pick(
      "OpenAI",
      [
        ["openai", "Responses"],
        ["openai_chat", "Chat Completions"],
      ],
      settings.provider,
    );
  const provider = providers.find((p) => p.name === name);
  if (!provider) return;
  await connection(h, settings, provider, restricted);
}

async function connection(
  h: Host,
  settings: Settings,
  provider: ProviderEntry,
  restricted: boolean,
) {
  const { name, kind, base_url } = provider;
  const preset = PROVIDERS[name];
  const host = base_url && urlOf(base_url)?.host;
  const current = settings.provider === name ? settings.model : null;
  const options: Option[] = [
    ["catalog", "Выбрать модель из каталога"],
    ["id", "Ввести ID модели"],
  ];
  if (kind === "custom" || preset?.envVar)
    options.push(["key", provider.has_key ? "Сменить ключ" : "Ввести ключ"]);
  if (!restricted) {
    options.push(["list", "Запросить список у провайдера"]);
    if (kind === "custom" || preset?.api === "openai_chat")
      options.push(["test", "Проверить подключение…"]);
  }
  if (kind === "custom" && settings.provider !== name)
    options.push(["remove", "Удалить подключение"]);
  const action = await h.pick([name, host, current].filter(Boolean).join(" · "), options);
  if (!action) return;
  if (action === "remove") {
    if (
      await h.review(
        "Удалить подключение?",
        `${name} · сохранённый ключ тоже будет удалён.`,
        "Удалить",
      )
    ) {
      await h.client.patchSettings({ custom: { name, remove: true } });
      h.notice("Подключение удалено.");
    }
    return;
  }
  if (action === "key") {
    if (
      await h.secret(name, async (key) => {
        await h.client.setKey(name, key);
      })
    )
      h.notice("Ключ сохранён.");
    return;
  }
  if (action === "test") {
    if (
      !(await h.review(
        "Отправить пробный запрос?",
        `${name} · ${current || provider.default_model || "модель по умолчанию"}\nПровайдер может списать плату за генерацию.`,
        "Проверить",
      ))
    )
      return;
    const test = await h.client.checkProvider({
      provider: name,
      ...(current ? { model: current } : {}),
    });
    h.notice(
      test.ok && test.error === null
        ? "Проверка прошла."
        : "Проверьте адрес, модель и ключ в /settings.",
    );
    return;
  }
  let model: string | null = null;
  if (action === "id") model = await h.input("ID модели", current ?? "");
  else {
    const remote =
      action === "list"
        ? await h.client.providerModels({ provider: name }).catch(() => null)
        : null;
    const models = remote?.length
      ? [...new Set(remote)]
      : fallbackModels(name, { defaultModel: provider.default_model ?? "" }, current);
    const title = remote?.length
      ? "Ответ провайдера"
      : action === "list"
        ? "Список недоступен · из каталога"
        : "Из каталога";
    const selected = await h.pick(title, [
      ...models.map((id, i): Option => [String(i), id]),
      ["id", "Ввести ID вручную"],
    ]);
    if (selected === null) return;
    model =
      selected === "id"
        ? await h.input("ID модели", current ?? "")
        : (models[Number(selected)] ?? null);
  }
  if (!model) return;
  if (/\p{Cc}/u.test(model) || /\s/.test(name))
    throw new UserIssue("Проверьте имя подключения и ID модели.");
  if (
    await h.review(
      "Сменить модель чата?",
      `${name} · ${model}\n${host || name} будет получать контекст диалога.`,
      "Выбрать",
    )
  ) {
    await h.command(`/model ${name} ${model}`);
  }
}

export async function settings(h: Host, networkOnly = false): Promise<void> {
  const s = await h.client.getSettings();
  const action = networkOnly
    ? "network"
    : await h.pick(`Настройки · ${s.provider} / ${s.model || "по умолчанию"}`, [
        ["providers", "Выбрать модель или настроить подключение"],
        ["add", "Добавить свой сервер"],
        [
          "network",
          `Сеть · ${h.closed ? "закрытый контур" : s.offline ? "без интернета" : "онлайн"}`,
        ],
        ["max_concurrent", `Параллельных запросов · ${s.max_concurrent_effective}`],
        ["max_cost", `Лимит стоимости · ${s.max_cost ?? "не задан"}`],
        ["access", h.access ? `Доступ в чате · ${ACCESS_LABELS[h.access]}` : "Доступ в чате"],
        [
          "queue",
          h.queueModeLabel ? `Когда Luna занята · ${h.queueModeLabel}` : "Когда Luna занята",
        ],
        ["theme", "Тема терминала"],
      ]);
  if (action === null) return;
  if (action === "queue") return h.queueMode?.();
  if (action === "providers") return selectProvider(h, s);
  if (action === "add") return addProvider(h, s);
  if (action === "theme" || action === "access") return h.command(`/${action}`);
  if (action === "network") {
    if (s.offline && h.closed) throw new UserIssue("Публичная сеть запрещена политикой запуска.");
    const next = !s.offline;
    if (
      !(await h.review(
        next ? "Включить режим без интернета?" : "Разрешить сетевые подключения?",
        next
          ? "Внешние каналы будут недоступны. Проверьте адрес модели."
          : "Модель и подключённые службы смогут использовать сеть в пределах политики машины.",
        "Применить",
      ))
    )
      return;
    const saved = await h.client.patchSettings({ offline: next });
    h.setOffline(saved.offline);
    h.notice(saved.offline ? "Включён режим без интернета." : "Настройки сети сохранены.");
    return;
  }
  if (action !== "max_concurrent" && action !== "max_cost") return;
  const parallel = action === "max_concurrent";
  const answer = await h.input(
    parallel ? "Лимит параллельных запросов" : "Лимит стоимости в долларах",
    String(s[action] ?? "auto"),
    "auto — значение по умолчанию",
  );
  if (answer === null) return;
  const value = answer === "auto" ? null : Number(answer);
  if (
    value !== null &&
    (!Number.isFinite(value) ||
      value < 0 ||
      (parallel && (!Number.isSafeInteger(value) || value < 1)))
  )
    throw new UserIssue("Проверьте значение лимита в /settings.");
  await h.client.patchSettings({ [action]: value });
  h.notice("Лимит сохранён.");
}
