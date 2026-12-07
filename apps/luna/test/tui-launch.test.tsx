/**
 * `launchTui`: защита от «застревания» и очистка (волна правок фазы 5b, A1–A2). Рендерер —
 * тестовый OpenTUI через подменённую фабрику; корневой компонент подменён: падающий при
 * отрисовке или пустой (дерева приложения с клавишами нет).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { CliRenderer, CliRendererConfig } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { type ReactNode, useEffect } from "react";
import { SIGNAL_EXIT } from "../src/signals.ts";
import type { LunaAppProps } from "../src/tui/app.tsx";
import { type LaunchDeps, launchTui, type TuiLaunch } from "../src/tui/run.tsx";

/** Пропсы не нужны подменённым компонентам: ни один их не читает. */
const LAUNCH = { props: {} } as unknown as TuiLaunch;

let setup: TestRendererSetup | null = null;

afterEach(() => {
  if (setup !== null && !setup.renderer.isDestroyed) setup.renderer.destroy();
  setup = null;
});

/**
 * Фабрика тестового рендерера с наблюдаемым `destroy`: рендерер создаётся с настройками,
 * которые передал `launchTui` (`exitOnCtrlC: false`, `onDestroy`).
 */
function renderer(): {
  deps: LaunchDeps;
  destroyed: () => number;
  configs: CliRendererConfig[];
} {
  let calls = 0;
  const configs: CliRendererConfig[] = [];
  return {
    configs,
    deps: {
      createRenderer: async (config) => {
        configs.push(config);
        setup = await createTestRenderer({ ...config, width: 40, height: 10 });
        const made = setup.renderer;
        const destroy = made.destroy.bind(made);
        made.destroy = () => {
          calls += 1;
          destroy();
        };
        return made;
      },
    },
    destroyed: () => calls,
  };
}

/** Дать React и рендереру отработать (монтирование, эффекты, кадр). */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await Bun.sleep(10);
    await setup?.renderOnce();
  }
}

function Boom(): ReactNode {
  throw new Error("кадр не собрался");
}

/** Корень без клавиш: как будто дерево приложения уже разобрано. */
function Gone(_props: LunaAppProps): ReactNode {
  return null;
}

describe("launchTui: падение отрисовки (A1)", () => {
  test("ошибка в дереве — выход 1, терминал восстановлен, затем luna: <сообщение>", async () => {
    const { deps, destroyed } = renderer();
    const order: string[] = [];
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      const code = await launchTui(LAUNCH, {
        ...deps,
        App: Boom,
        err: (text) => order.push(`err:${text}`),
      });
      order.push(`destroy:${destroyed()}`);
      expect(code).toBe(1);
      expect(destroyed()).toBe(1);
      expect(order).toEqual(["err:luna: кадр не собрался\n", "destroy:1"]);
    } finally {
      quiet.mockRestore();
    }
  });

  test("запасные клавиши без дерева: Ctrl+Q — выход 0", async () => {
    const { deps, destroyed } = renderer();
    const run = launchTui(LAUNCH, { ...deps, App: Gone });
    await settle();
    setup?.mockInput.pressKey("q", { ctrl: true });
    expect(await run).toBe(0);
    expect(destroyed()).toBe(1);
  });

  test("запасные клавиши без дерева: Ctrl+C дважды — 130, один раз — ничего", async () => {
    const { deps } = renderer();
    let clock = 0;
    let done: number | null = null;
    const run = launchTui(LAUNCH, { ...deps, App: Gone, now: () => clock }).then((code) => {
      done = code;
      return code;
    });
    await settle();
    setup?.mockInput.pressCtrlC();
    await settle();
    expect(done).toBeNull();
    clock += 2_000; // вне окна: снова первое нажатие
    setup?.mockInput.pressCtrlC();
    await settle();
    expect(done).toBeNull();
    clock += 300;
    setup?.mockInput.pressCtrlC();
    expect(await run).toBe(130);
  });
});

describe("launchTui: очистка (A2)", () => {
  const counts = () => Object.keys(SIGNAL_EXIT).map((s) => process.listenerCount(s));

  test("SIGTERM — код 143, destroy вызван, обработчики сигналов сняты", async () => {
    const before = counts();
    const { deps, destroyed } = renderer();
    const run = launchTui(LAUNCH, { ...deps, App: Gone });
    await settle();
    // свои обработчики стоят (рендерер может добавить и свои — `exitSignals`)
    expect(counts().every((n, i) => n > (before[i] ?? 0))).toBe(true);
    process.emit("SIGTERM");
    expect(await run).toBe(SIGNAL_EXIT.SIGTERM);
    // рендерер мог разрушить себя и сам (его `exitSignals`): `destroy` идемпотентен
    expect(destroyed()).toBeGreaterThanOrEqual(1);
    expect(counts()).toEqual(before);
  });

  test("исключение после создания рендерера — destroy вызван, ошибка наружу, сигналы сняты", async () => {
    const before = counts();
    const destroy = { calls: 0 };
    const keyInput = new EventEmitter();
    keyInput.on = () => {
      throw new Error("клавиатура недоступна");
    };
    const broken = {
      keyInput,
      destroy: () => {
        destroy.calls += 1;
      },
      closed: Promise.resolve(),
    } as unknown as CliRenderer;
    await expect(
      launchTui(LAUNCH, { createRenderer: async () => broken, App: Gone }),
    ).rejects.toThrow("клавиатура недоступна");
    expect(destroy.calls).toBe(1);
    expect(counts()).toEqual(before);
  });
});

/** Тосты ошибок, которые получил корень через `errors` (как `LunaApp`). */
const toasted: string[] = [];

function ErrorSink(props: LunaAppProps): ReactNode {
  const { errors } = props;
  useEffect(() => errors?.subscribe((text) => toasted.push(text)), [errors]);
  return null;
}

describe("launchTui: необработанные ошибки (A3)", () => {
  test("консоль OpenTUI не открывается; ошибка — тост во время работы и stderr после destroy", async () => {
    toasted.length = 0;
    const { deps, destroyed, configs } = renderer();
    const order: string[] = [];
    // рендерер сам пишет ошибку в (перехваченную) консоль — в тесте её глушим
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const before = process.listenerCount("unhandledRejection");
    try {
      const run = launchTui(LAUNCH, {
        ...deps,
        App: ErrorSink,
        err: (text) => order.push(`err:${text}:${destroyed()}`),
      });
      await settle();
      expect(configs[0]?.openConsoleOnError).toBe(false);
      process.emit("unhandledRejection", new Error("промис упал"), Promise.resolve());
      process.emit("uncaughtException", new Error("исключение"));
      process.emit("uncaughtException", new Error("исключение"));
      await settle();
      expect(toasted).toEqual(["промис упал", "исключение", "исключение"]);
      // консоль поверх экрана не показана
      expect(setup?.renderer.console.visible ?? false).toBe(false);
      setup?.mockInput.pressKey("q", { ctrl: true });
      expect(await run).toBe(0);
      // в stderr — после destroy, без повторов
      expect(order).toEqual(["err:luna: промис упал\n:1", "err:luna: исключение\n:1"]);
      expect(process.listenerCount("unhandledRejection")).toBe(before);
    } finally {
      quiet.mockRestore();
    }
  });
});
