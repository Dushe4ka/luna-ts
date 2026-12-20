// Строки провайдера могут содержать ключ, адрес с параметрами или фрагмент запроса.
// Для окна и системных уведомлений собираем текст только из известных сообщений и кодов.

/** Запуск оборвался остановкой или падением сервера (`INTERRUPTED` сервера). */
export const SERVER_INTERRUPTED = "interrupted by a restart";

export function restartText(hasChangesTab: boolean): string {
  const where = hasChangesTab ? " во вкладке «Изменения»" : "";
  return `Луна перезапустилась. Часть изменений могла сохраниться. Перед повтором проверьте файлы${where}.`;
}

const NETWORK = /^network problem talking to ([^\s:]+):/;

/** Имя для сверки с настройками, не для показа. */
export function unreachableProvider(text: string): string | null {
  return NETWORK.exec(text.trim())?.[1] ?? null;
}

const AUTH = "Сервер модели не принял API-ключ. Проверьте ключ в разделе «Модель и сервер».";
const RATE = "Сервер модели ограничивает частоту запросов. Подождите и повторите.";
const CONTEXT =
  "Разговор больше не помещается в окно контекста модели. Начните новую задачу или сократите запрос.";

interface TaskError {
  message: string;
  details?: string;
  retry?: boolean;
}

/** Подробности никогда не содержат произвольное тело ответа или исключение транспорта. */
export function modelError(text: string): TaskError | null {
  const t = text.trim();
  if (unreachableProvider(t) !== null) {
    return {
      message: "Нет связи с сервером модели.",
      details: "Проверьте подключение к сети и доступность сервера.",
      retry: true,
    };
  }
  if (/^\S+ rejected the API key \(/.test(t)) {
    return { message: AUTH, details: "Ошибка авторизации на сервере модели.", retry: true };
  }
  if (t.startsWith("the conversation no longer fits the model's context window")) {
    return { message: CONTEXT, details: "Превышен лимит токенов модели.", retry: false };
  }
  if (/^\S+ is rate limiting requests/.test(t)) {
    return { message: RATE, details: "Превышен лимит запросов к модели.", retry: true };
  }
  const code = /^(?:[\w.-]+: )?HTTP (\d{3})(?=:|$)/.exec(t)?.[1];
  if (!code) return null;
  const details = `HTTP ${code}`;
  if (code.startsWith("3")) {
    return {
      message:
        "Перенаправление заблокировано. Проверьте конечный адрес сервера модели в настройках.",
      details,
    };
  }
  if (code === "400") {
    return {
      message: "Сервер модели отклонил запрос. Проверьте выбранную модель и параметры запроса.",
      details,
      retry: true,
    };
  }
  if (code === "413") {
    return {
      message: "Запрос слишком большой. Сократите запрос или уберите часть вложений.",
      details,
      retry: false,
    };
  }
  if (code === "401" || code === "403") return { message: AUTH, details, retry: true };
  if (code === "429") return { message: RATE, details, retry: true };
  return {
    message: "Сервер модели вернул ошибку. Проверьте выбранную модель и параметры запроса.",
    details,
    retry: true,
  };
}

// Готовые сообщения клиента без переменных полей. Произвольный текст сюда не попадает.
const LOCAL_MESSAGES = new Set([
  "Модель недоступна",
  "Ошибка модели",
  "нет ключа",
  "Не указана папка проекта.",
  "Путь к папке проекта должен быть абсолютным.",
  "Сессия принадлежит другой папке.",
  "Папка не отмечена как доверенная. Перезапустите luna в ней и подтвердите доверие.",
  "Неизвестный провайдер.",
  "Сервер не понял запрос.",
  "Дождитесь окончания ответа, затем повторите.",
]);

/** Повтор предлагаем только для распознанного отказа, не при неопределённом исходе. */
export function describeTaskError(error: string): TaskError {
  if (error === SERVER_INTERRUPTED) return { message: restartText(false) };
  if (LOCAL_MESSAGES.has(error)) return { message: error, retry: true };
  if (
    error.startsWith("Связь с сервером Luna прервалась") ||
    error.startsWith("Нет связи с сервером Luna")
  ) {
    return {
      message:
        "Связь с Luna потеряна. Результат неизвестен. Перед повтором проверьте файлы и историю задачи.",
    };
  }
  if (error.startsWith("Решение не принято:"))
    return { message: "Решение не принято. Проверьте запрос подтверждения." };
  if (error.startsWith("budget reached:"))
    return { message: "Достигнут лимит стоимости задачи. Проверьте настройки лимита." };
  if (error.startsWith("cancelled: an approval waited "))
    return { message: "Ход отменён. Время ожидания подтверждения истекло." };
  if (error === "session_busy")
    return { message: "Дождитесь окончания ответа, затем повторите.", retry: true };
  if (error.startsWith("Не удалось подготовить ход:")) {
    const reason = error.includes("No API key for ")
      ? "Укажите API-ключ в разделе «Модель и сервер»."
      : "Проверьте настройки проекта и модели.";
    return { message: `Не удалось подготовить ход. ${reason}`, retry: true };
  }
  if (error.startsWith("Фоновая задача «") || error.startsWith("фоновая сессия «")) {
    return { message: "Ошибка фоновой задачи. Проверьте её историю." };
  }
  return (
    modelError(error) ?? {
      message: "Не удалось подтвердить результат. Перед повтором проверьте файлы и историю задачи.",
    }
  );
}

/** Текст для системных уведомлений и компактного чата. */
export function taskErrorText(error: string): string {
  return describeTaskError(error).message;
}
