// Черновик принимает только открытый редактор нужной сессии.
export function requestExtensionDraft(id: string): boolean {
  return !window.dispatchEvent(
    new CustomEvent("luna:extension-draft", { detail: id, cancelable: true }),
  );
}

export function listenForExtensionDraft(id: string, append: () => void) {
  const receive = (event: Event) => {
    if ((event as CustomEvent<string>).detail !== id || event.defaultPrevented) return;
    event.preventDefault();
    append();
  };
  window.addEventListener("luna:extension-draft", receive);
  return () => window.removeEventListener("luna:extension-draft", receive);
}
