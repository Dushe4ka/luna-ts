/**
 * Перенос только по пробелам (критика дизайна B5). Перенос «word» OpenTUI рвёт строку и после
 * `/`, `.`, `-`, `(`: путь `~/.config/luna/credentials.toml` и команда `luna config set-key`
 * разваливались посреди слова. Здесь строки режутся заранее по измеренной ширине блока;
 * слово длиннее строки режется по ширине (иначе оно не поместится вовсе).
 */
import type { BoxRenderable, RGBA } from "@opentui/core";
import { type ReactNode, useRef, useState } from "react";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Слово длиннее `width` колонок — кусками по ширине (по графемам). */
function splitLong(word: string, width: number): string[] {
  const parts: string[] = [];
  let part = "";
  for (const { segment } of graphemes.segment(word)) {
    if (part !== "" && Bun.stringWidth(part + segment) > width) {
      parts.push(part);
      part = "";
    }
    part += segment;
  }
  if (part !== "") parts.push(part);
  return parts;
}

/**
 * Перенести `text` по пробелам в строки не шире `width` колонок. Переводы строк сохраняются,
 * пробелы на месте переноса убираются.
 */
export function wrapWords(text: string, width: number): string {
  if (width <= 0) return text;
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const candidate = line === "" ? word : `${line} ${word}`;
      if (Bun.stringWidth(candidate) <= width) {
        line = candidate;
        continue;
      }
      if (line !== "") out.push(line);
      if (Bun.stringWidth(word) <= width) {
        line = word;
        continue;
      }
      const parts = splitLong(word, width);
      line = parts.pop() ?? "";
      out.push(...parts);
    }
    out.push(line);
  }
  return out.join("\n");
}

/**
 * Текст с переносом по пробелам: ширина блока берётся из раскладки (`onSizeChange`), до замера
 * действует перенос OpenTUI.
 */
export function WordWrapText(props: { text: string; fg: RGBA }): ReactNode {
  const box = useRef<BoxRenderable>(null);
  const [width, setWidth] = useState(0);
  return (
    <box
      ref={box}
      onSizeChange={() => {
        const measured = box.current?.width ?? 0;
        if (measured > 0) setWidth(measured);
      }}
    >
      <text fg={props.fg}>{width > 0 ? wrapWords(props.text, width) : props.text}</text>
    </box>
  );
}
