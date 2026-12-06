/**
 * Скрытая подкоманда `luna __tui-selfcheck`: проверка, что собранный бинарник поднимает OpenTUI
 * (нативную библиотеку, React-реконсилер, markdown) без терминала и что в него встроены все
 * встроенные TOML-темы. Кадр рисуется во внеэкранный буфер тест-рендерера, поэтому
 * stdin/stdout могут быть не TTY (смоук в CI).
 */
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
    deps.out(`tui-selfcheck ok ${WIDTH}x${HEIGHT} themes=${themes}\n`);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.err(`tui-selfcheck failed: ${message}\n`);
    return 1;
  }
}
