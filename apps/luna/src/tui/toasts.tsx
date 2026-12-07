/**
 * Тосты TUI (аналог `App.notify` Textual в `PY/luna/tui/app.py` и `chat.py`): короткие
 * уведомления справа сверху поверх всего экрана. Видно не больше {@link TOAST_LIMIT} сразу
 * (лишний старый уходит), каждый исчезает через свой срок (по умолчанию {@link TOAST_MS}).
 *
 * Вид — Textual `Toast`: фон `panel`, полоса слева цвета уровня (`info` — `ok`, `warn` —
 * `warn`, `error` — `err`), заголовок жирным. Текст литеральный (`literal`): уведомления
 * несут названия сессий и вывод команд.
 */
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useSyncExternalStore } from "react";
import type { ThemeToken } from "../ui/themes/index.ts";
import { StripeBlock } from "./blocks.tsx";
import { literal } from "./text.ts";
import { useTheme } from "./theme.ts";

/** Уровень тоста (Textual `severity`: information / warning / error). */
export type ToastLevel = "info" | "warn" | "error";

/** Один тост. */
export interface Toast {
  id: number;
  level: ToastLevel;
  text: string;
  /** Заголовок (Python `title=`): например, строка команды, ответ которой в тосте. */
  title?: string;
}

/** Настройки одного тоста. */
export interface ToastOptions {
  level?: ToastLevel;
  title?: string;
  /** Сколько тост виден, мс; по умолчанию {@link TOAST_MS}. */
  timeoutMs?: number;
}

/** Сколько тостов видно сразу. */
export const TOAST_LIMIT = 3;
/** Срок тоста по умолчанию, мс. */
export const TOAST_MS = 4_000;
/** Ширина тоста (Textual `Toast { width: 60; max-width: 50% }`). */
const TOAST_WIDTH = 60;

/** Полоса слева по уровню. */
const STRIPE: Readonly<Record<ToastLevel, ThemeToken>> = { info: "ok", warn: "warn", error: "err" };

/** Таймер: запустить `fn` через `ms`, вернуть отмену; тесты подставляют свой. */
export type ToastTimer = (fn: () => void, ms: number) => () => void;

const realTimer: ToastTimer = (fn, ms) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

/**
 * Очередь тостов, не зависящая от рендерера; совместима с `useSyncExternalStore`.
 */
export class ToastStore {
  private toasts: readonly Toast[] = [];
  private readonly timers = new Map<number, () => void>();
  private readonly listeners = new Set<() => void>();
  private readonly timer: ToastTimer;
  private nextId = 0;
  private disposed = false;

  constructor(opts: { timer?: ToastTimer } = {}) {
    this.timer = opts.timer ?? realTimer;
  }

  /** Показать тост; возвращает его id. После `dispose` ничего не делает. */
  push(text: string, opts: ToastOptions = {}): number {
    if (this.disposed) return -1;
    this.nextId += 1;
    const id = this.nextId;
    const toast: Toast = {
      id,
      level: opts.level ?? "info",
      text,
      ...(opts.title !== undefined ? { title: opts.title } : {}),
    };
    const next = [...this.toasts, toast];
    // лишние старые уходят сразу
    while (next.length > TOAST_LIMIT) {
      const old = next.shift();
      if (old !== undefined) this.forget(old.id);
    }
    this.toasts = next;
    this.timers.set(
      id,
      this.timer(() => this.dismiss(id), opts.timeoutMs ?? TOAST_MS),
    );
    this.emit();
    return id;
  }

  /** Убрать тост раньше срока. */
  dismiss(id: number): void {
    if (!this.toasts.some((t) => t.id === id)) return;
    this.forget(id);
    this.toasts = this.toasts.filter((t) => t.id !== id);
    this.emit();
  }

  /** Текущие тосты, старые первыми; тот же массив, пока ничего не менялось. */
  getSnapshot = (): readonly Toast[] => this.toasts;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /** Снять все таймеры и подписчиков. */
  dispose(): void {
    this.disposed = true;
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
    this.listeners.clear();
  }

  private forget(id: number): void {
    this.timers.get(id)?.();
    this.timers.delete(id);
  }

  private emit(): void {
    for (const fn of [...this.listeners]) fn();
  }
}

/** Тосты справа сверху поверх экрана (рисовать после основного содержимого). */
export function Toasts(props: { store: ToastStore }): ReactNode {
  const toasts = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot);
  const { color } = useTheme();
  const { width } = useTerminalDimensions();
  if (toasts.length === 0) return null;
  const boxWidth = Math.max(20, Math.min(TOAST_WIDTH, Math.floor(width / 2)));
  return (
    <box position="absolute" top={0} right={1} width={boxWidth} zIndex={200} flexDirection="column">
      {toasts.map((toast) => (
        <box key={toast.id} marginTop={1} flexShrink={0}>
          <StripeBlock stripe={STRIPE[toast.level]} paddingY={1}>
            {toast.title !== undefined ? (
              <text fg={color.text} attributes={TextAttributes.BOLD}>
                {literal(toast.title)}
              </text>
            ) : null}
            <text fg={color.text}>{literal(toast.text)}</text>
          </StripeBlock>
        </box>
      ))}
    </box>
  );
}
