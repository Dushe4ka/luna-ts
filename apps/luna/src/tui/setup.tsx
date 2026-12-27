/** Мастер до сессии. Один рендерер на весь диалог, без агента, опроса и анимаций. */
import { createCliRenderer, type KeyEvent } from "@opentui/core";
import { createRoot, useKeyboard, usePaste, useTerminalDimensions } from "@opentui/react";
import { useMemo, useRef, useState } from "react";
import { MAX_SECRET, SecretInterrupted } from "../cli/secret.ts";
import type { Ask, Choice, Page, translate } from "../cli/wizard.ts";
import type { CliDeps } from "../cli.ts";
import { detectDark } from "../ui/termbg.ts";
import { resolveTheme } from "../ui/themes/index.ts";
import { CrashGuard } from "./crash-guard.tsx";
import { literal } from "./text.ts";
import { buildTuiTheme, type TuiTheme } from "./theme.ts";

type Translate = ReturnType<typeof translate>;

const clean = (text: string) => literal(text).replace(/[\n\t]/g, " ");

export function WizardPage({
  page,
  color,
  t,
  submit,
  interrupt,
}: {
  page: Page;
  color: TuiTheme["color"];
  t: Translate;
  submit(value: string | null): void;
  interrupt(): void;
}) {
  const { width, height } = useTerminalDimensions();
  const small = width < 54 || height < 19;
  const [query, setQuery] = useState("");
  // Скрытое поле живёт только в ref. Даже в момент вставки буфер кадра содержит лишь маску.
  const buffer = useRef("");
  const sent = useRef(false);
  const [overflow, setOverflow] = useState(false);
  const secret = page.input === "secret";
  const filter = page.input === "search" || page.input === "model";
  const [cursor, setCursor] = useState(
    Math.max(0, page.rows?.findIndex(([id]) => id === page.focus) ?? 0),
  );
  const rows = useMemo(() => {
    const source = page.rows ?? [];
    if (!filter || !query.trim()) return source;
    const id = query.trim();
    const matches = source.filter(([, label]) => label.toLowerCase().includes(id.toLowerCase()));
    if (page.input === "model" && !matches.some(([value]) => value === id)) {
      const manual: Choice = [id, `${t("Ввести ID", "Use ID")}  ${id}`];
      if (!matches.length) return [manual];
      matches.push(manual);
    }
    return matches;
  }, [query, page, filter, t]);
  const edit = (text: string) => {
    if (!page.input || sent.current) return;
    const tooLong = text.length > MAX_SECRET;
    setOverflow(tooLong);
    buffer.current = tooLong ? "" : text;
    setQuery(secret ? "•".repeat(Math.min(12, buffer.current.length)) : buffer.current);
    setCursor(0);
  };
  const finish = (value: string | null) => {
    if (sent.current) return;
    sent.current = true;
    buffer.current = "";
    submit(value);
  };
  usePaste((event) => {
    event.preventDefault();
    edit(buffer.current + clean(new TextDecoder().decode(event.bytes).trim()));
  });
  useKeyboard((key: KeyEvent) => {
    key.preventDefault();
    if (sent.current) return;
    if (key.ctrl && ["c", "d", "q"].includes(key.name)) {
      buffer.current = "";
      sent.current = true;
      interrupt();
    } else if (key.name === "escape") finish(null);
    else if (key.name === "return" || key.name === "kpenter") {
      if (overflow) return;
      if (page.input && !filter) finish(buffer.current.trim());
      else if (rows[cursor]) finish(rows[cursor][0]);
    } else if (rows.length && ["up", "down", "tab"].includes(key.name)) {
      const step = key.name === "up" || (key.name === "tab" && key.shift) ? -1 : 1;
      setCursor((i) => (i + step + rows.length) % rows.length);
    } else if (key.name === "backspace") edit(Array.from(buffer.current).slice(0, -1).join(""));
    else if (key.ctrl && key.name === "u") edit("");
    else if (!key.ctrl && !key.meta && key.sequence && !/\p{Cc}/u.test(key.sequence)) {
      edit(buffer.current + key.sequence);
    }
  });

  const padding = small ? 1 : 3;
  const bodyWidth = Math.max(10, Math.min(width, 82) - 2 * padding);
  const hint = overflow
    ? t("Слишком длинный ввод. Повторите.", "Input too long. Try again.")
    : page.error || page.hint;
  const hintLines = hint
    ? hint
        .split("\n")
        .reduce((n, line) => n + Math.max(1, Math.ceil(Bun.stringWidth(line) / bodyWidth)), 0)
    : 0;
  const count = Math.max(1, height - (small ? 3 : 9) - hintLines - (page.input ? 1 : 0));
  const start = Math.min(
    Math.max(0, rows.length - count),
    Math.max(0, cursor - Math.floor(count / 2)),
  );
  const keys =
    page.input && !filter
      ? t("Enter принять · Esc назад", "Enter accept · Esc back")
      : t("↑↓ Tab выбор · Enter открыть · Esc отмена", "↑↓ Tab select · Enter open · Esc cancel");
  return (
    <box
      width="100%"
      height="100%"
      backgroundColor={color.bg}
      justifyContent="center"
      alignItems="center"
    >
      <box
        width={Math.min(width, 82)}
        paddingX={padding}
        paddingY={small ? 0 : 1}
        backgroundColor={color.panel}
        flexDirection="column"
      >
        <text fg={color.strong} marginBottom={small ? 0 : 1}>
          <strong>{`Luna  /  ${clean(page.title)}`}</strong>
        </text>
        {page.input ? (
          <text
            fg={color.text}
            wrapMode="none"
          >{`› ${query.slice(-Math.max(1, bodyWidth - 4))}▏`}</text>
        ) : null}
        {rows.slice(start, start + count).map(([id, label], i) => {
          const active = i + start === cursor;
          return (
            <text
              key={id}
              marginTop={!small && !page.input && id === "open" ? 1 : 0}
              wrapMode="none"
              truncate
              fg={
                active
                  ? color.on_primary
                  : !page.input && id === "open"
                    ? color.primary
                    : color.text
              }
              bg={active ? color.primary : color.panel}
            >{`${active ? "›" : " "} ${clean(label)}`}</text>
          );
        })}
        {filter && query && !rows.length ? (
          <text fg={color.muted}>{t("Нет совпадений", "No matches")}</text>
        ) : null}
        {hint ? (
          <text
            fg={page.error || overflow ? color.err : color.text}
            marginTop={small ? 0 : 1}
            wrapMode="char"
          >
            {literal(hint)}
          </text>
        ) : null}
        <text fg={color.muted} marginTop={small ? 0 : 1}>
          {width < 44 ? "↑↓  Tab  Enter  Esc" : keys}
        </text>
      </box>
    </box>
  );
}

export async function renderWizard<T>(
  deps: CliDeps,
  theme: string,
  t: Translate,
  run: (ask: Ask) => Promise<T>,
): Promise<T> {
  const darkTerminal = await (deps.detectDark?.() ?? detectDark({ env: deps.env }));
  const { color } = buildTuiTheme(resolveTheme(theme, { env: deps.env, darkTerminal }).theme);
  let stopped = false;
  let rejectPage: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    rejectPage?.();
  };
  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    openConsoleOnError: false,
    onDestroy: stop,
  });
  const root = createRoot(renderer);
  let step = 0;
  try {
    return await run(async (page) => {
      if (stopped) throw new SecretInterrupted();
      const reply = Promise.withResolvers<string | null>();
      rejectPage = () => reply.reject(new SecretInterrupted());
      root.render(
        <CrashGuard onCrash={stop}>
          <WizardPage
            key={step++}
            page={page}
            t={t}
            color={color}
            submit={reply.resolve}
            interrupt={stop}
          />
        </CrashGuard>,
      );
      const value = await reply.promise;
      rejectPage = undefined;
      root.render(<text fg={color.text}>{t("Подождите…", "Please wait…")}</text>);
      return value;
    });
  } finally {
    try {
      root.unmount();
    } finally {
      renderer.destroy();
      await renderer.closed;
    }
  }
}
