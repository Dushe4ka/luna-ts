/**
 * Понятный русский текст для `ServerError` клиента (перенос `luna/tui/errors.py`, `readable`).
 */

/** Тексты для машинных кодов ошибок сервера. */
const ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  offline_skill: "В режиме без интернета установите скил из локальной папки.",
  invalid_extension: "Проверьте имя и параметры расширения.",
  extension_change_failed:
    "Не удалось сохранить изменение. Проверьте источник и права доступа, затем обновите список.",
  extensions_unavailable: "Не удалось загрузить расширения. Проверьте настройки скилов и MCP.",
  workdir_not_trusted:
    "Папка не отмечена как доверенная. Перезапустите luna в ней и подтвердите доверие.",
  workdir_not_absolute: "Путь к папке проекта должен быть абсолютным.",
  workdir_required: "Не указана папка проекта.",
  profile_conflict: "Профиль чата изменился. Проверьте получателя и повторите отправку.",
  profile_blocked: "Проверьте модель и подключения в настройках профиля.",
  profile_busy: "Дождитесь окончания работы агента и повторите выбор профиля.",
  session_busy: "Дождитесь окончания ответа, затем повторите.",
  client_command: "Эту команду выполняет сам TUI.",
  workdir_mismatch: "Сессия принадлежит другой папке.",
  unknown_provider: "Неизвестный провайдер.",
  key_not_needed: "Этому провайдеру ключ не нужен.",
  empty_key: "Ключ пустой.",
  bad_key: "Ключ содержит недопустимые символы: только печатные ASCII без пробелов.",
  too_large: "Ключ слишком длинный.",
  bad_request: "Сервер не понял запрос.",
  cannot_store: "Не удалось сохранить ключ в файл.",
  confirm_full_required: "Полный доступ нужно подтвердить.",
  not_a_directory: "Это не папка.",
});

/** `HTTP <код>: <деталь>`; `s` — как `re.DOTALL` Python. */
const HTTP = /^HTTP (\d+): (.*)$/s;

/** Сбои транспорта клиента (префикс до первого `": "`). */
const TRANSPORT: Readonly<Record<string, string>> = Object.freeze({
  "cannot reach the Luna server": "Нет связи с сервером Luna",
  "connection to the Luna server dropped": "Связь с сервером Luna прервалась",
});

/** Python `str.strip()` без аргументов: пробельные символы с обоих концов. */
const strip = (text: string): string => text.replace(/^\s+|\s+$/gu, "");

/**
 * Текст, который увидит пользователь, для неудачного вызова сервера. Принимает ошибку
 * (берётся `message`) или готовую строку.
 */
export function readable(err: Error | string): string {
  const coded = err instanceof Error ? (err as { code?: unknown; detail?: unknown }) : null;
  if (coded?.code === "invalid_setting") {
    const detail = typeof coded.detail === "string" ? coded.detail : "";
    return `Неверное значение настройки: ${detail}`;
  }
  const text = typeof err === "string" ? err : err.message;
  const match = HTTP.exec(text);
  if (match) {
    const status = match[1] ?? "";
    const detail = match[2] ?? "";
    const known = Object.hasOwn(ERROR_TEXT, strip(detail)) ? ERROR_TEXT[strip(detail)] : "";
    return known || `Сервер Luna ответил ${status}: ${detail}`;
  }
  const at = text.indexOf(": ");
  const head = at < 0 ? text : text.slice(0, at);
  if (Object.hasOwn(TRANSPORT, head)) {
    return `${TRANSPORT[head]}${at < 0 ? "" : text.slice(at)}`;
  }
  return text;
}
