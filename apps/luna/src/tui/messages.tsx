/**
 * Блоки ленты чата (перенос `UserMessage`, `LunaMessage`, `SystemMessage`, `NoticeRow`, строки
 * «Luna думает» и последней мысли из `PY/luna/tui/chat.py`; отступы и цвета — `luna.tcss`).
 *
 * Отступы: у каждого блока `margin-bottom: 1`. Textual схлопывает соседние вертикальные отступы,
 * yoga — нет, поэтому верхний отступ сообщения пользователя (`margin: 1`) ставится только первому
 * элементу ленты: дальше его поглощает нижний отступ предыдущего блока, как в Textual.
 *
 * Все тексты данных идут через `literal` (Review Focus 4).
 */

import type { NoticeLevel } from "@luna/protocol";
import { TextAttributes, type TreeSitterClient } from "@opentui/core";
import { createContext, type ReactNode, useContext } from "react";
import { StripeBlock } from "./blocks.tsx";
import { PulseGlyph } from "./pulse.tsx";
import { literal } from "./text.ts";
import { type TuiTheme, useAppSyntaxStyle, useTheme } from "./theme.ts";
import { WordWrapText } from "./wrap.tsx";

/**
 * Клиент tree-sitter для подсветки кода в markdown; `null` — глобальный клиент OpenTUI.
 * Тесты подставляют `MockTreeSitterClient`: настоящий не успевает подняться до `destroy`.
 */
export const TreeSitterContext = createContext<TreeSitterClient | null>(null);

/** Подпись индикатора работы. */
export const THINKING_LABEL = "Luna думает";

/** Сообщение пользователя: жирный маркер «› » цвета `primary` и литеральный текст (не markdown). */
export function UserMessage(props: { text: string; first?: boolean }): ReactNode {
  const { color } = useTheme();
  return (
    <box
      flexShrink={0}
      marginTop={props.first ? 1 : 0}
      marginLeft={1}
      marginRight={1}
      marginBottom={1}
    >
      <StripeBlock stripe="primary">
        <text fg={color.text}>
          <span fg={color.primary} attributes={TextAttributes.BOLD}>
            {"› "}
          </span>
          {literal(props.text)}
        </text>
      </StripeBlock>
    </box>
  );
}

/** Markdown со стилем приложения; до появления `SyntaxStyle` — простой текст. */
function Markdown(props: {
  text: string;
  streaming: boolean;
  fg: keyof TuiTheme["color"];
}): ReactNode {
  const theme = useTheme();
  const style = useAppSyntaxStyle();
  const treeSitter = useContext(TreeSitterContext);
  const content = literal(props.text);
  const fg = theme.color[props.fg];
  if (style === null) return <text fg={fg}>{content}</text>;
  return treeSitter === null ? (
    <markdown content={content} syntaxStyle={style} streaming={props.streaming} fg={fg} />
  ) : (
    <markdown
      content={content}
      syntaxStyle={style}
      streaming={props.streaming}
      fg={fg}
      treeSitterClient={treeSitter}
    />
  );
}

/** Блок ответа Luna: markdown с отступом под сообщением пользователя (`margin: 0 1 1 3`). */
export function LunaMessage(props: { text: string; streaming?: boolean }): ReactNode {
  return (
    <box flexShrink={0} marginLeft={3} marginRight={1} marginBottom={1}>
      <Markdown text={props.text} streaming={props.streaming ?? false} fg="text" />
    </box>
  );
}

/** Вывод локальных команд (справка, результаты): приглушённый markdown без подписи. */
export function SystemMessage(props: { text: string }): ReactNode {
  return (
    <box flexShrink={0} marginLeft={3} marginRight={1} marginBottom={1}>
      <Markdown text={props.text} streaming={false} fg="muted" />
    </box>
  );
}

/** Цвет текста уведомления по уровню (`NoticeRow.-<уровень>` в `luna.tcss`). */
const NOTICE_COLOR = {
  dim: "muted",
  ok: "muted",
  info: "primary",
  warn: "warn",
  error: "err",
} as const satisfies Record<NoticeLevel, keyof TuiTheme["color"]>;

/**
 * Короткая строка статуса (результат команды, verify, форматтер, сжатие истории). У `warn` и
 * `error` — полоса слева того же цвета, фона нет.
 */
export function NoticeRow(props: { level: NoticeLevel; text: string }): ReactNode {
  const { color } = useTheme();
  const token = NOTICE_COLOR[props.level];
  // команды и пути в уведомлении не рвутся посреди слова (B5)
  const text = <WordWrapText fg={color[token]} text={literal(props.text)} />;
  const striped = props.level === "warn" || props.level === "error";
  return (
    <box flexShrink={0} flexDirection="column" marginLeft={3} marginRight={1} marginBottom={1}>
      {striped ? (
        <StripeBlock stripe={token} background="bg" paddingX={0}>
          <box paddingLeft={1}>{text}</box>
        </StripeBlock>
      ) : (
        text
      )}
    </box>
  );
}

/** «Luna думает»: пульсирующий глиф, пока нет текста ответа (`ChatPane PulseGlyph`). */
export function ThinkingRow(props: { withThought?: boolean }): ReactNode {
  return (
    <box flexShrink={0} marginLeft={2} marginRight={1} marginBottom={props.withThought ? 0 : 1}>
      <PulseGlyph label={THINKING_LABEL} />
    </box>
  );
}

/** Последняя мысль модели: одна приглушённая курсивная строка, длинная — обрезается. */
export function ThoughtLine(props: { text: string }): ReactNode {
  const { color } = useTheme();
  return (
    <box flexShrink={0} height={1} marginLeft={4} marginRight={1} marginBottom={1}>
      <text fg={color.muted} attributes={TextAttributes.ITALIC} wrapMode="none" truncate>
        {literal(props.text).replace(/\s+/g, " ").trim()}
      </text>
    </box>
  );
}
