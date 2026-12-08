// Строка расхода сервера («12k in · 3k out · $0.04») — по-русски для панели «О задаче».

/** Токены словами интерфейса; меньше тысячи — «<1k», а не «0k». */
export function usageText(summary: string): string {
  const count = (n: string) => (n === "0" ? "<1" : n);
  return summary
    .replace(/\b(\d+)k in\b/u, (_, n: string) => `${count(n)}k на входе`)
    .replace(/\b(\d+)k out\b/u, (_, n: string) => `${count(n)}k на выходе`);
}
