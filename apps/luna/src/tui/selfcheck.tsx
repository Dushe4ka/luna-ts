/**
 * Скрытая подкоманда `luna __tui-selfcheck`: проверка, что собранный бинарник поднимает OpenTUI
 * (нативную библиотеку, React-реконсилер, markdown) без терминала и что в него встроены все
 * встроенные TOML-темы. Кадр рисуется во внеэкранный буфер тест-рендерера, поэтому
 * stdin/stdout могут быть не TTY (смоук в CI).
 *
 * Второй кадр — всё приложение `LunaApp` на {@link APP_WIDTH}×{@link APP_HEIGHT} (смоук сборки
 * экранов): клиент ходит в сервер протокола v1 в этом же процессе (`createApp` +
 * `FakeProvider`) без сети, база и настройки — во временном каталоге, настоящие не трогаются.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { FakeProvider } from "@luna/core";
import { SyntaxStyle } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { testRender } from "@opentui/react/test-utils";
import { act, useMemo } from "react";
import type { CliDeps } from "../cli.ts";
import { BUILTIN_ORDER, loadThemes } from "../ui/themes/index.ts";

/** Размер внеэкранного кадра самопроверки. */
const WIDTH = 60;
const HEIGHT = 12;

/** Маркер, который обязан появиться в кадре. */
const MARKER = "luna tui selfcheck";

/** Размер кадра приложения. */
const APP_WIDTH = 80;
const APP_HEIGHT = 24;
/** Сколько ждать первого полного кадра приложения, мс. */
const APP_WAIT_MS = 10_000;
/** Строка статуса появляется, когда сессия открыта (`plan: off`). */
const APP_MARKER = "plan: off";

/** Кадр самопроверки: рамка, широкие символы и markdown (экспорт для тестов). */
export function SelfcheckFrame() {
  const renderer = useRenderer();
  const style = useMemo(
    () => SyntaxStyle.fromStyles({ default: { fg: "#E6EDF3" } }, renderer.nativeScene),
    [renderer],
  );
  return (
    <box border title={MARKER} width={WIDTH} height={HEIGHT} flexDirection="column">
      <text>{MARKER}</text>
      <text>Привет · 日本語 · 😀</text>
      <markdown content={"**markdown** и `код`"} syntaxStyle={style} />
    </box>
  );
}

/** Число встроенных тем, загруженных `loadThemes`; нет хоть одной — ошибка. */
function builtinThemes(env: CliDeps["env"]): number {
  const ids = new Set(loadThemes(env).themes.map((t) => t.id));
  const missing = BUILTIN_ORDER.filter((id) => !ids.has(id));
  if (missing.length > 0) throw new Error(`built-in themes are missing: ${missing.join(", ")}`);
  return BUILTIN_ORDER.length;
}

/**
 * Рисует `SelfcheckFrame` и загружает темы; 0 — кадр с маркером и все встроенные темы на
 * месте, 1 — любая ошибка (текст в stderr).
 */
export async function runTuiSelfcheck(_argv: string[], deps: CliDeps): Promise<number> {
  try {
    const themes = builtinThemes(deps.env);
    const setup = await testRender(<SelfcheckFrame />, { width: WIDTH, height: HEIGHT });
    let frame: string;
    try {
      await setup.renderOnce();
      frame = setup.captureCharFrame();
    } finally {
      act(() => setup.renderer.destroy());
    }
    if (!frame.includes(MARKER)) throw new Error("marker is missing from the frame");
    await appFrame();
    deps.out(
      `tui-selfcheck ok ${WIDTH}x${HEIGHT} app=${APP_WIDTH}x${APP_HEIGHT} themes=${themes}\n`,
    );
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.err(`tui-selfcheck failed: ${message}\n`);
    return 1;
  }
}

/**
 * Кадр `LunaApp` против сервера в процессе: ошибка, если строка статуса не появилась за
 * {@link APP_WAIT_MS}. Временный каталог и сервер убираются на любом пути.
 */
async function appFrame(): Promise<void> {
  const [{ createApp, shutdown }, { makeSessionBuild }, { LunaApp }] = await Promise.all([
    import("../server/app.ts"),
    import("../server/runtime.ts"),
    import("./app.tsx"),
  ]);
  const tmp = mkdtempSync(join(tmpdir(), "luna-selfcheck-"));
  const home = join(tmp, "home");
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".state"),
    LUNA_DB: join(home, "luna.db"),
    NO_MOTION: "1",
  };
  const app = createApp({
    token: "t",
    env,
    trustCheck: null,
    build: makeSessionBuild({ env, providerFactory: () => new FakeProvider([]) }),
  });
  const client = new LunaClient({
    baseUrl: "http://luna.selfcheck",
    token: "t",
    fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
  });
  try {
    const sessionId = await client.createSession(tmp);
    const setup = await testRender(
      <LunaApp
        client={client}
        workdir={tmp}
        sessionId={sessionId}
        provider="fake"
        model="selfcheck"
        themeChoice="moonlight"
        darkTerminal
        motion={false}
        env={env}
      />,
      { width: APP_WIDTH, height: APP_HEIGHT, exitOnCtrlC: false },
    );
    try {
      const deadline = Date.now() + APP_WAIT_MS;
      for (;;) {
        await act(async () => {
          await Bun.sleep(20);
          await setup.renderOnce();
        });
        if (setup.captureCharFrame().includes(APP_MARKER)) break;
        if (Date.now() > deadline) throw new Error("the app frame has no status bar");
      }
    } finally {
      act(() => setup.renderer.destroy());
    }
  } finally {
    await client.close();
    await shutdown(app);
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
