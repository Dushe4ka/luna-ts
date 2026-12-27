import type { LunaClient } from "@luna/client";
import type { AccessLevel } from "@luna/core";
import type { Env } from "../../commands/base.ts";

export type Option = readonly [value: string, label: string];

/** Один диалог за раз. Закрытие поля или списка не подтверждает действие. */
export interface Host {
  client: LunaClient;
  env: Env;
  sessionId: string;
  access?: AccessLevel | null;
  workdir: string;
  offline: boolean;
  closed: boolean;
  pick(title: string, options: readonly Option[], current?: string): Promise<string | null>;
  input(title: string, initial?: string, hint?: string): Promise<string | null>;
  secret(
    provider: string,
    save: (token: string) => Promise<void>,
    telegram?: boolean,
  ): Promise<boolean>;
  review(title: string, body: string, action?: string): Promise<boolean>;
  notice(text: string): void;
  open(workdir: string, sessionId: string): void;
  command(line: string): Promise<void>;
  queueMode?(): Promise<void>;
  queueModeLabel?: string;
  refresh(): Promise<unknown>;
  setOffline(offline: boolean): void;
  setChannels(visible: boolean): void;
}

/** Токены, настройки и служба относятся только к машине запуска. */
export function localServer(url: string): boolean {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i.test(url);
}

/** Не выводим детали ответа HTTP или переданные ключи. */
export class UserIssue extends Error {}
