import { type Check, collect } from "../doctor.ts";
import { commandResult } from "./base.ts";
import { register } from "./registry.ts";

// Чат ведёт историю. Пути, имена серверов и необработанные ошибки CLI здесь не показываем.
const labels: Record<string, [string, string]> = {
  path: [
    "Команда luna доступна процессу",
    "Процесс не видит luna в PATH. Проверьте команду в новом терминале.",
  ],
  config: ["Настройки доступны для записи", "Нет доступа к папке настроек"],
  state: ["Хранилище доступно для записи", "Нет доступа к хранилищу"],
  shell: ["Оболочка найдена", "Оболочка не найдена. В Windows проверьте Git Bash."],
  git: ["Git найден", "Git не найден. Проверьте установку Git."],
  server: ["Проверка сервера пройдена", "Проверьте локальный сервер Luna"],
  key: ["Ключ настроен или не требуется", "Проверьте ключ и настройки провайдера"],
  offline: ["", "Проверьте настройки работы без интернета"],
  LSP: ["Языковой сервер найден", "Языковой сервер не найден или язык не определён"],
};

function line(check: Check): string {
  if (check.name === "offline" && check.ok)
    return check.detail === "вкл" ? "Без интернета — включено" : "Без интернета — выключено";
  if (check.name === "server" && check.ok && check.detail === "не запущен")
    return "Фоновый сервер не обнаружен";
  const pair = labels[check.name];
  if (!pair) return "";
  return check.ok ? `✓ ${pair[0]}` : (check.info ? "• " : "! ") + pair[1];
}

register("/doctor", "диагностика установки Luna", "read", async ({ env, workdir }, arg) => {
  if (arg) return commandResult({ text: "Используйте /doctor без аргументов." });
  try {
    const checks = await collect({ env, cwd: workdir });
    const summary = checks.some((c) => !c.ok && !c.info)
      ? "Есть замечания"
      : "Основные проверки пройдены";
    const lines = new Set(checks.map(line).filter(Boolean));
    return commandResult({ text: [summary, ...lines].join("\n") });
  } catch {
    return commandResult({
      notices: [
        {
          level: "error",
          text: "Не удалось выполнить диагностику. Запустите luna doctor в терминале.",
        },
      ],
    });
  }
});
