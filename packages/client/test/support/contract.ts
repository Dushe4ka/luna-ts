/**
 * Настоящий TS-сервер Luna в процессе теста для контрактных тестов `@luna/client`: приложение
 * из `apps/luna/test/support/server.ts` (временные HOME / XDG_* / LUNA_DB, `FakeProvider` по
 * сессиям) на `127.0.0.1` со свободным портом и `LunaClient` к нему.
 *
 * `HeldProvider` держит ход посреди запроса модели до `release()` — без задержек по времени,
 * чтобы отключение, переподключение, отмена и удаление во время хода шли детерминированно.
 */
import type { FakeProvider, ModelEvent, ModelRequest, Provider } from "@luna/core";
import type { LunaApp } from "../../../../apps/luna/src/server/app.ts";
import {
  type Env,
  type MakeAppOptions,
  makeApp,
  type Served,
  serve,
} from "../../../../apps/luna/test/support/server.ts";
import { LunaClient } from "../../src/index.ts";

export type { Env } from "../../../../apps/luna/test/support/server.ts";
export {
  cleanup,
  makeEnv,
  settle,
  until,
} from "../../../../apps/luna/test/support/server.ts";

/**
 * Провайдер, который после `after` событий модели в запросе номер `request` (с нуля) ждёт
 * `release()`. Отмена хода прерывает ожидание, как прервала бы настоящий поток модели.
 */
export class HeldProvider implements Provider {
  readonly name = "fake";
  private readonly gate = Promise.withResolvers<void>();
  private readonly holding = Promise.withResolvers<void>();
  private calls = 0;

  constructor(
    readonly inner: FakeProvider,
    private readonly after = 0,
    private readonly request = 0,
  ) {}

  /** Ход дошёл до точки удержания. */
  get reached(): Promise<void> {
    return this.holding.promise;
  }

  /** Отпустить ход. */
  release(): void {
    this.gate.resolve();
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const held = this.calls++ === this.request;
    let count = 0;
    for await (const event of this.inner.stream(request)) {
      if (held && count === this.after) await this.wait(request.signal);
      count++;
      yield event;
    }
    if (held && count <= this.after) await this.wait(request.signal);
  }

  private async wait(signal: AbortSignal): Promise<void> {
    this.holding.resolve();
    const aborted = Promise.withResolvers<void>();
    const onAbort = () => aborted.reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([this.gate.promise, aborted.promise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export interface Contract {
  app: LunaApp;
  served: Served;
  client: LunaClient;
  /** Клиент с другим токеном к тому же серверу. */
  clientWith(token: string): LunaClient;
  close(): Promise<void>;
}

/** Поднять сервер (токен `t`) и клиента к нему. */
export function startServer(env: Env, opts: MakeAppOptions = {}): Contract {
  const app = makeApp(env, opts);
  const served = serve(app);
  const clients: LunaClient[] = [];
  const clientWith = (token: string) => {
    const made = new LunaClient({ baseUrl: served.base, token });
    clients.push(made);
    return made;
  };
  const client = clientWith("t");
  return {
    app,
    served,
    client,
    clientWith,
    async close() {
      for (const made of clients) await made.close();
      await served.close();
    },
  };
}
