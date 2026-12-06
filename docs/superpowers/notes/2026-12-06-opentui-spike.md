# Спайк OpenTUI + React (фаза 5a, задача 1)

Дата: 2026-12-06. Версии: `react` 19.2.9, `@opentui/core` 0.9.13, `@opentui/react` 0.9.13,
`@types/react` 19.2.18 (dev, последняя 19.2.x), bun 1.4.2, macOS (Apple Silicon, darwin-arm64).

**Решение: идём.** Все пять функциональных пунктов (1, 2, 3, 5, 6) работают, p95 кадра в
бенчмарке ~5 мс на `renderOnce()` и ~8 мс на полный кадр (React + `renderOnce()`) при пороге 33 мс.

Тесты: `apps/luna/test/tui-spike.test.tsx` (9 тестов). Бенчмарк:
`bun apps/luna/test/tui-stream-bench.ts`. Смоук: `scripts/ci/smoke-tui.sh`.

## Настройки JSX

- Корневой `tsconfig.json`: `"jsx": "react-jsx"`, `"jsxImportSource": "@opentui/react"` — так, как
  требуют ограничения фазы; документация OpenTUI (React binding) не требует другого. `@opentui/react`
  отдаёт `./jsx-runtime` и `./jsx-dev-runtime`, bun и `tsc` подхватывают их без плагинов.
- `@types/react@19.2.18` нужен: `jsx-namespace.d.ts` OpenTUI делает `import type * as React from "react"`,
  а `react` типов не несёт. Поставлен в `devDependencies` `apps/luna`.
- Biome 2.6.9 линтит `.tsx` без изменений `biome.json`. Правило «компонент внутри функции»
  (`noNestedComponentDefinitions`) срабатывает и в тестах — тестовые компоненты на уровне модуля.
- Файл без JSX (бенчмарк `.ts`) использует `createElement("markdown", …)` — типы intrinsic-элементов
  OpenTUI работают и там.

## Ответы на вопросы спайка

### 1. Ширина символов в рамке — работает

`<box border width={40} height={8}>` со строками `Привет, мир`, `日本語`, `😀 ок`: правая `│` стоит в
колонке 39 во всех строках рамки (колонка считается `Bun.stringWidth`, не `.length`). Широкие CJK
и эмодзи занимают по 2 ячейки, выравнивание не ломается.

### 2. Вставка — работает, для чата берём `<textarea>`

`mockInput.pasteBracketedText` (bracketed paste) доставляет текст целиком.

- `<textarea>`: `"строка 1\nстрока 2\r\nстрока 3"` → `plainText` = три строки через `\n`.
  `\r\n` и одиночный `\r` нормализуются в `\n`.
- `<input>` (однострочный): переводы строк **выбрасываются без разделителя** —
  `"строка 1\nстрока 2"` → `"строка 1строка 2"` (слова склеиваются). `onInput` получает то же значение.
- Вывод для 5b: поле ввода чата — `<textarea>` (отправка — свой обработчик Enter, перевод строки
  — Shift+Enter / вставка).

### 3. Markdown — работает, цвета токенов темы передаются

- `<markdown content syntaxStyle>` рендерит заголовок (без `#`), список, `**жирный**` (маркеры скрыты,
  `conceal` по умолчанию) и блок кода без ограждения ```` ``` ````.
- Цвета: `SyntaxStyle.fromStyles({ "markup.heading": …, keyword: …, default: … }, owner)`.
  **Важно:** в 0.9.13 владелец обязателен — `renderer.nativeScene` (из `useRenderer()`), иначе
  исключение «SyntaxStyle requires an explicit resource owner». Ключи — scope'ы tree-sitter
  (`keyword`, `number`, …) и `markup.*`. Тест проверяет, что `const` в блоке `ts` окрашен цветом
  `keyword` из нашего `SyntaxStyle` — значит, токены темы Luna лягут напрямую.
- Подсветка кода асинхронная (tree-sitter в воркере): первые кадры — простой текст, цвета через
  ~90 мс после первой инициализации. В тестах ждать по реальному времени, не по проходам рендера.
- Дописывание: `content` растёт в 3 шага с `streaming={true}`, последний шаг — `streaming={false}`;
  итоговый кадр байт-в-байт равен кадру полного текста, отрисованного за раз.
- `renderer.destroy()` уничтожает **глобальный** клиент tree-sitter (`destroyTreeSitterClient`):
  в тестах без проверки подсветки markdown получает `MockTreeSitterClient({ autoResolveTimeout: 0 })`
  через `treeSitterClient`, иначе в лог сыплются «Code highlighting failed …».

### 4. Стриминг — p95 далеко ниже 33 мс

Сценарий: 50 000 символов, дельты по 8 символов (6250 дельт), источник ≈16 000 символов/с
(в разы быстрее реальной модели), аккумулятор сбрасывается в React-состояние `setInterval` 30 Гц,
после каждого сброса `renderOnce()`; test-renderer 100×40; `<markdown streaming>` внутри
`<scrollbox stickyScroll stickyStart="bottom">`, как ответ в чате.

macOS, 3 прогона:

| прогон | кадров | `renderOnce` p50 / p95 / max, мс | кадр (React + render) p50 / p95 / max, мс | CPU всего, мс (доля стены) |
|---|---|---|---|---|
| 1 | 119 | 2.39 / 4.86 / 6.86 | 4.61 / 7.65 / 15.99 | 1398 (35%) |
| 2 | 121 | 2.43 / 5.22 / 9.32 | 5.00 / 7.94 / 15.31 | 1414 (35%) |
| 3 | 119 | 2.35 / 4.93 / 7.24 | 4.59 / 7.89 / 15.15 | 1424 (36%) |

Без `scrollbox` (markdown прямо в корне) — `renderOnce` p95 ~3.6–4.5 мс. Стена ~4 с (таймер
источника 2 мс на macOS дрейфует). CPU включает источник, склейку строк и таймеры. Ограничение
замера: test-renderer не пишет в настоящий терминал, стоимость вывода ANSI в TTY не учтена.

### 5. Сборка — работает на macOS локально

- `bun run build` (`bun build --compile …`) собирает `dist/luna` (~80 МБ) с OpenTUI:
  `./dist/luna __tui-selfcheck </dev/null` → `tui-selfcheck ok 60x12`, код 0.
- Нативная библиотека встроена: копия бинарника вне репозитория отрабатывает при **убранном**
  пакете `@opentui/core-darwin-arm64` из `node_modules`.
- Подсветка tree-sitter в скомпилированном бинарнике тоже работает (отдельная проба: `const`
  окрашен через ~90 мс) — воркер и wasm встраиваются.
- `bun.lock` содержит все платформенные пакеты (`core-{darwin,linux,win32}-{x64,arm64}`, musl) —
  `bun install --frozen-lockfile` в CI возьмёт нужный.
- `luna --version` остаётся мгновенным (~0.08 с): `__tui-selfcheck` грузится лениво.
- CI: `bun run smoke` (включает `smoke-tui.sh`) идёт на ubuntu и macOS; на Windows остальные смоуки
  не идут, поэтому добавлен отдельный шаг `bash scripts/ci/smoke-tui.sh dist/luna` (скрипт сам
  находит `dist/luna.exe`). Результат на трёх ОС — по зелёному CI ветки.

### 6. Клавиши — работают

`useKeyboard` получает (`mockInput.pressKey("b", { ctrl: true })` и т. п.):

- Ctrl+B → `name: "b"`, `ctrl: true` (sequence `\x02`);
- Ctrl+G → `name: "g"`, `ctrl: true` (sequence `\x07`);
- Esc → `name: "escape"`, `ctrl: false` (sequence `\x1b`).

Ctrl+B и Ctrl+G приходят синхронно. **Esc — с задержкой ~20 мс** по таймеру парсера stdin:
одиночный ESC неоднозначен (может начинать escape-последовательность), парсер ждёт реальное
время. В тестах ждать `Bun.sleep`, а не `waitFor` (тот считает проходы рендера).

## Найденные ограничения и заметки для 5b

- `SyntaxStyle` требует владельца `renderer.nativeScene` — тема создаётся внутри дерева
  (`useRenderer`), не на уровне модуля.
- React предупреждает «An update to Root … not wrapped in act(...)» при `renderer.destroy()` вне
  `act`: в тестах и в `runTuiSelfcheck` — `act(() => setup.renderer.destroy())`.
- `renderer.destroy()` гасит глобальный клиент tree-sitter — один рендерер на процесс, в тестах
  без проверки подсветки — `MockTreeSitterClient`.
- `<input>` склеивает многострочную вставку — для чата только `<textarea>`.
- Esc приходит с задержкой ~20 мс (ожидаемо для терминалов без kitty keyboard protocol).
- `luna __tui-selfcheck` рисует через `testRender` из `@opentui/react/test-utils` во внеэкранный
  буфер: терминал не нужен, stdin/stdout могут быть не TTY.
