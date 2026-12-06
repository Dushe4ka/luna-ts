/**
 * Бенчмарк спайка OpenTUI (фаза 5a, задача 1, вопрос 4): стриминг ответа в `<markdown>`.
 *
 * Ответ на 50 000 символов приходит дельтами по 8 символов; дельты копятся в аккумуляторе и
 * уходят в React-состояние своим `setInterval` с частотой 30 Гц; после каждого сброса кадр
 * рисуется `renderOnce()` в test-renderer 100×40. Markdown лежит в `<scrollbox>`, прилипшем к
 * низу, — как ответ в чате. Печатает число кадров, p50/p95 времени
 * `renderOnce()` и полного кадра (обновление React + `renderOnce()`), суммарное CPU процесса.
 *
 * Это скрипт, не тест (`bun test` берёт только `*.test.*`): `bun apps/luna/test/tui-stream-bench.ts`.
 * CI цифры не проверяет; цифры macOS — в `docs/superpowers/notes/2026-12-06-opentui-spike.md`.
 */
import { SyntaxStyle } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { testRender } from "@opentui/react/test-utils";
import { act, createElement, useMemo, useState } from "react";

const TOTAL_CHARS = 50_000;
const DELTA_CHARS = 8;
const FLUSH_HZ = 30;
/** Темп источника: столько дельт за один тик в `PRODUCER_TICK_MS` (≈16 000 символов/с). */
const DELTAS_PER_TICK = 4;
const PRODUCER_TICK_MS = 2;
const WIDTH = 100;
const HEIGHT = 40;

/** Markdown-ответ нужной длины: заголовки, абзацы, списки, жирный и блоки кода. */
function makeAnswer(size: number): string {
  const chunks: string[] = [];
  let length = 0;
  for (let i = 0; length < size; i++) {
    const part = [
      `## Раздел ${i + 1}`,
      "",
      `Абзац номер ${i + 1}: **жирный** текст, \`код\` и обычные слова для переноса строк. `.repeat(
        3,
      ),
      "",
      "- первый пункт списка",
      "- второй пункт с **акцентом**",
      "",
      "```ts",
      `function step${i}(value: number): number {`,
      `  return value * ${i + 1};`,
      "}",
      "```",
      "",
    ].join("\n");
    chunks.push(part);
    length += part.length;
  }
  return chunks.join("").slice(0, size);
}

/** Перцентиль отсортированного массива (ближайший ранг). */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, rank)] ?? 0;
}

let push: ((text: string, streaming: boolean) => void) | null = null;

/** Компонент ответа: состояние — накопленный текст и признак «ещё идёт». */
function Answer() {
  const renderer = useRenderer();
  const style = useMemo(
    () =>
      SyntaxStyle.fromStyles(
        {
          "markup.heading": { fg: "#58A6FF", bold: true },
          "markup.strong": { bold: true },
          "markup.raw": { fg: "#A5D6FF" },
          keyword: { fg: "#FF7B72" },
          default: { fg: "#E6EDF3" },
        },
        renderer.nativeScene,
      ),
    [renderer],
  );
  const [state, setState] = useState({ text: "", streaming: true });
  push = (text, streaming) => setState({ text, streaming });
  // как в чате 5b: ответ в прокрутке, прилипшей к низу (виден хвост, а не начало)
  return createElement(
    "scrollbox",
    { stickyScroll: true, stickyStart: "bottom", width: WIDTH, height: HEIGHT },
    createElement("markdown", {
      content: state.text,
      syntaxStyle: style,
      streaming: state.streaming,
    }),
  );
}

async function main(): Promise<void> {
  const answer = makeAnswer(TOTAL_CHARS);
  const setup = await testRender(createElement(Answer), { width: WIDTH, height: HEIGHT });
  const renderTimes: number[] = [];
  const frameTimes: number[] = [];
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  try {
    await setup.renderOnce();
    let offset = 0;
    let accumulated = "";
    let dirty = false;
    let rendering = false;

    /** Один кадр: накопленное — в React, затем `renderOnce()`. */
    const frame = async (streaming: boolean) => {
      const started = performance.now();
      act(() => push?.(accumulated, streaming));
      const renderStarted = performance.now();
      await setup.renderOnce();
      const ended = performance.now();
      renderTimes.push(ended - renderStarted);
      frameTimes.push(ended - started);
    };

    await new Promise<void>((resolve, reject) => {
      const producer = setInterval(() => {
        for (let i = 0; i < DELTAS_PER_TICK && offset < answer.length; i++) {
          accumulated += answer.slice(offset, offset + DELTA_CHARS);
          offset += DELTA_CHARS;
          dirty = true;
        }
        if (offset >= answer.length) clearInterval(producer);
      }, PRODUCER_TICK_MS);
      const flusher = setInterval(() => {
        if (rendering || !dirty) {
          if (offset >= answer.length && !dirty && !rendering) {
            clearInterval(flusher);
            resolve();
          }
          return;
        }
        dirty = false;
        rendering = true;
        frame(true).then(
          () => {
            rendering = false;
          },
          (err: unknown) => {
            clearInterval(producer);
            clearInterval(flusher);
            reject(err);
          },
        );
      }, 1000 / FLUSH_HZ);
    });
    // финальный кадр: поток закончился, `streaming` выключается
    await frame(false);
    const last = setup.captureCharFrame();
    if (!last.includes("step")) throw new Error("в кадре нет хвоста ответа после стриминга");
  } finally {
    act(() => setup.renderer.destroy());
  }
  const cpu = process.cpuUsage(cpuStart);
  const wallMs = performance.now() - wallStart;
  const renders = [...renderTimes].sort((a, b) => a - b);
  const frames = [...frameTimes].sort((a, b) => a - b);
  const fmt = (n: number) => n.toFixed(2);
  console.log(`символов: ${answer.length}, дельт: ${Math.ceil(answer.length / DELTA_CHARS)}`);
  console.log(`кадров: ${frames.length}, стена: ${fmt(wallMs)} мс`);
  console.log(
    `renderOnce мс: p50 ${fmt(percentile(renders, 50))}, p95 ${fmt(percentile(renders, 95))}, ` +
      `max ${fmt(renders.at(-1) ?? 0)}`,
  );
  console.log(
    `кадр (React + renderOnce) мс: p50 ${fmt(percentile(frames, 50))}, ` +
      `p95 ${fmt(percentile(frames, 95))}, max ${fmt(frames.at(-1) ?? 0)}`,
  );
  console.log(
    `CPU мс: user ${fmt(cpu.user / 1000)}, system ${fmt(cpu.system / 1000)}, ` +
      `всего ${fmt((cpu.user + cpu.system) / 1000)} (${fmt(((cpu.user + cpu.system) / 1000 / wallMs) * 100)}% стены)`,
  );
}

await main();
process.exit(0);
