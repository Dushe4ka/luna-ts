/**
 * Unified diff цветами темы (перенос `PY/luna/ui/diffview.py`, `render_diff` с явной палитрой):
 * заголовки файлов и контекст — `muted`, ханки — `primary`, добавленные строки — `add` на
 * `add_bg`, удалённые — `del` на `del_bg`. Фон — только под текстом строки, как у `rich`.
 *
 * Текст выводится литерально (`literal`): ESC-последовательности из диффа не уходят в терминал.
 */
import type { ReactNode } from "react";
import type { ThemeToken } from "../ui/themes/index.ts";
import { literal } from "./text.ts";
import { useTheme } from "./theme.ts";

/** Роль строки диффа. */
export type DiffRole = "header" | "hunk" | "add" | "del" | "ctx";

/** Цвета роли: текст и (для `add`/`del`) фон под текстом. */
const STYLES: Readonly<Record<DiffRole, { fg: ThemeToken; bg?: ThemeToken }>> = {
  header: { fg: "muted" },
  hunk: { fg: "primary" },
  add: { fg: "add", bg: "add_bg" },
  del: { fg: "del", bg: "del_bg" },
  ctx: { fg: "muted" },
};

/**
 * Роль строки. `---`/`+++` — заголовки файла только до первого ханка: внутри ханка это
 * удалённая `-- x` / добавленная `++ x` строка.
 */
function lineRole(line: string, inHunk: boolean): DiffRole {
  if (!inHunk && (line.startsWith("+++") || line.startsWith("---"))) return "header";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

/** Роли всех строк текста (разделитель — `\n`, как `text.split("\n")` в Python). */
export function diffRoles(text: string): DiffRole[] {
  let inHunk = false;
  return text.split("\n").map((line) => {
    const role = lineRole(line, inHunk);
    inHunk = inHunk || role === "hunk";
    return role;
  });
}

/** Дифф построчно цветами текущей темы. */
export function DiffView(props: { text: string }): ReactNode {
  const { color } = useTheme();
  const lines = props.text.split("\n");
  const roles = diffRoles(props.text);
  return (
    <box flexDirection="column" flexShrink={0}>
      {lines.map((line, i) => {
        const style = STYLES[roles[i] ?? "ctx"];
        const text = literal(line);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: строки диффа неизменны
          <text key={i} fg={color[style.fg]}>
            {text === "" ? (
              " "
            ) : style.bg !== undefined ? (
              <span fg={color[style.fg]} bg={color[style.bg]}>
                {text}
              </span>
            ) : (
              text
            )}
          </text>
        );
      })}
    </box>
  );
}
