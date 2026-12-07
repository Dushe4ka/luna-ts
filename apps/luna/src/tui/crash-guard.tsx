/**
 * Граница ошибок вокруг `LunaApp`. Без неё ошибка отрисовки оставляла на экране стек от
 * границы OpenTUI, а клавиши приложения уже не работали — пользователь застревал в
 * полноэкранном режиме. Здесь ошибка уходит в `onCrash`: `launchTui` восстанавливает терминал
 * и печатает `luna: <сообщение>` в stderr с кодом 1.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";

export class CrashGuard extends Component<
  { onCrash(error: unknown): void; children?: ReactNode },
  { crashed: boolean }
> {
  override state = { crashed: false };

  static getDerivedStateFromError(): { crashed: boolean } {
    return { crashed: true };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo): void {
    this.props.onCrash(error);
  }

  override render(): ReactNode {
    return this.state.crashed ? null : this.props.children;
  }
}
