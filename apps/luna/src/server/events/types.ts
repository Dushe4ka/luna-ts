/** Изолированные наблюдения источников. В cursor нельзя помещать содержимое файлов. */
export interface EventItem {
  id: string;
  label: string;
  text?: string;
  path?: string;
  url?: string;
  removed?: boolean;
}
export interface Observation {
  cursor: string;
  items: EventItem[];
  detail?: string;
}
export interface ScanOptions {
  preview: boolean;
  signal: AbortSignal;
  now: number;
  needText: boolean;
  /** Небольшая порция для одной проверки моделью. */
  semantic?: boolean;
  canRead?: (relativePath: string) => boolean;
  allowUrl?: (url: URL) => boolean;
}
/** Только подготовленное сообщение для человека. Сырые ошибки источников не показываем. */
export class EventProblem extends Error {}
