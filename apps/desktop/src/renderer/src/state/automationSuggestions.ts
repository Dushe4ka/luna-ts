// Персональное предпочтение окна. Возможность открыть явно запрошенную схему остаётся.
const key = "luna.chat.automationSuggestions";
let fallback = true;

export function suggestAutomations() {
  try {
    return window.localStorage.getItem(key) !== "off";
  } catch {
    return fallback;
  }
}

export function setSuggestAutomations(enabled: boolean) {
  fallback = enabled;
  try {
    window.localStorage.setItem(key, enabled ? "on" : "off");
  } catch {
    // Хранилище окна может быть отключено.
  }
}
