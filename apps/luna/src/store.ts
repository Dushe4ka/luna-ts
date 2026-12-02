/** Где живёт база приложения (`luna.db`): журнал сессий, доверие к папкам, состояние сессий. */
import { join } from "node:path";
import { userConfigDir } from "@luna/core";

type Env = Record<string, string | undefined>;

/** `$LUNA_DB`, иначе `<каталог настроек>/luna.db`. */
export function dbPath(env: Env): string {
  return env.LUNA_DB ?? join(userConfigDir(env), "luna.db");
}
