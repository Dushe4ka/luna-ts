/** Только смонтированный редактор нужной сессии может принять комментарий. */
type Submit = (text: string) => Promise<boolean>;
const editors = new Map<string, Submit>();

export async function sendReviewComment(id: string, text: string): Promise<boolean> {
  const send = editors.get(id);
  if (!send || !text.trim()) return false;
  try {
    return await send(text);
  } catch {
    return false;
  }
}

export function listenForReviewComment(id: string, send: Submit) {
  editors.set(id, send);
  return () => {
    if (editors.get(id) === send) editors.delete(id);
  };
}
