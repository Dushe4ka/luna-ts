// Черновик принимает только открытый редактор нужной сессии.
export function requestExtensionDraft(
  id: string,
  text = "Помоги подключить скил или MCP: ",
): boolean {
  if (!text.trim()) return false;
  return !window.dispatchEvent(
    new CustomEvent("luna:extension-draft", { detail: { id, text }, cancelable: true }),
  );
}

export function listenForExtensionDraft(id: string, append: (text: string) => void) {
  const receive = (event: Event) => {
    const detail = (event as CustomEvent<{ id: string; text: string }>).detail;
    if (
      detail?.id !== id ||
      typeof detail.text !== "string" ||
      !detail.text.trim() ||
      event.defaultPrevented
    )
      return;
    event.preventDefault();
    append(detail.text);
  };
  window.addEventListener("luna:extension-draft", receive);
  return () => window.removeEventListener("luna:extension-draft", receive);
}
