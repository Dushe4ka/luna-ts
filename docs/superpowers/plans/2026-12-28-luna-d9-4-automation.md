# D9.4 · План реализации автоматизаций Luna

> Для исполнителей. Предпочтительный способ — `superpowers:subagent-driven-development` с отдельным рецензентом для каждого задания. При последовательной работе применяется `superpowers:executing-plans`. Отметки в документе относятся к будущей реализации.

**Цель.** От первого поручения в чате до воспроизводимого исполнения и отладки одной версии сценария из Desktop, TUI и Telegram.

**Архитектура.** Существующий сервер остаётся владельцем времени, прав и истории. Детерминированное ядро выдаёт готовые шаги. Сервер проверяет полномочия и выполняет действия через адаптеры. Все клиенты видят один черновик и одни результаты.

**Стек.** TypeScript проекта, Bun 1.4.2, SQLite журнала, Zod, локальный HTTP и SSE, React и Electron для Desktop. [Спецификация и точные правила](../specs/2026-12-28-luna-d9-4-automation-design.md) · [Отчёт ревью](../notes/2026-12-28-luna-d9-4-design-review.md) · база `639464f` · состояние плана — на согласовании.

## Общие условия

- Результат D9.4 состоит из связанных этапов I–VI. Внутри каждого задания сначала тест, затем минимальная реализация. Проверки задания — его тест и профильные регрессии, проверка типов и независимое ревью. Команды этапа из последней таблицы выполняются при завершении этапа. Дальнейшие задания пользуются опубликованным внутренним интерфейсом предыдущих. За флагом `automationsV1` незавершённые методы не объявляются доступными. Существующие API, события и поведение D9.3 сохраняются. Подключение на реальном профиле, выпуск и развёртывание сюда не входят.
- В каждой задаче отдельный исполнитель и свежий рецензент. Рецензент получает участок спецификации, diff, команды и результат. Сначала сверяет поведение, затем корректность, сбои, права и затраты. Возвращает воспроизведение и серьёзность. Автор добавляет регрессионный тест, исправляет, получает повторное ревью. До закрытия замечаний, меняющих поведение, зависимые задания не объединять. Финальное сквозное ревью выполняет другой агент.
- Пути от корня `luna-ts`. Новые модули подключать через существующие публичные экспорты соответствующих пакетов. Без Node и Bun в браузерных зависимостях. В протоколе проверки на границах, конечный `assertNever`. Пути только через `Workspace`, запуск процессов только через `packages/core/src/platform/process.ts`. Модели из реестра. Никакого переноса секретов в граф, ошибки, дочернюю среду и журнал. Поиск не стартует MCP, установка не выдаёт права.
- Все проверки на временных HOME, XDG_CONFIG_HOME, LUNA_DB и проекте. Время, файловый наблюдатель, сеть, Telegram, модель и цена детерминированы. `FakeProvider`, подменённый транспорт, `packages/core/test/fixtures/mcp-echo-server.ts`. Запрещены реальные ключи, исходящие сообщения и нагрузка на провайдеров. Для платформенных тестов изолированная машина и локальные фикстуры. Проверить правила текущего `AGENTS.md` перед началом.
- Контрольные числа — режимы 1/3/6 или пользовательское число, три попытки всего, история 90/14/30 дней и год для статистики, 500 МБ по умолчанию. Инженерные предложения из спецификации можно менять после измерений с фиксацией причины. Отклонение от согласованного поведения обсуждается отдельно.
- При работе по UI сохранить принятый прототип `Luna-D9.4-Blocks.html` как ориентир, сверить `PRODUCT.md` и правила визуальных скилов перед разработкой. Согласованное поведение зафиксировано в разделах 5, 7 и 8 спецификации и проверяется независимо от доступности локального демо. Продукт не читает файлы из Downloads.
- Для проверок сначала запускается указанный новый тест и фиксируется ожидаемое падение по названному контракту. После реализации тот же тест должен пройти, включая проверки ниже. Затем `bun run typecheck`, профильные регрессии и ревью. Для каждого коммита добавлять только перечисленные файлы и связанные экспорты через `git add -- <пути задания>`, сверять `git diff --cached --check`. Полный `bun run check` при закрытии каждого этапа. Оценка успешности — код 0, ни одной пропущенной целевой проверки. Имена будущих модулей ниже — предложение до реализации.

## Пять рисков для независимой проверки

| Сбой | Обязательный результат | Задание |
|---|---|---|
| Ответ после потери аренды, получатель уже принял действие | Старый исполнитель не создаёт новый шаг, неизвестный эффект не повторяется автоматически | 06, 10 |
| Смена версии при открытом окне и позднее событие | Не терять остаток, не смешивать версии, ровно одно закрытие окна | 09, 13 |
| Проба с закреплением при смене прав или адресата | Запрещённые примеры недоступны, никаких рабочих эффектов или продвижения курсора | 04, 22 |
| Исчерпание квоты при трёх параллельных запросах и повторе провайдера | Последнее разрешение выдаётся один раз, верхняя граница совпадает с числом реальных вызовов | 15 |
| Сон на границе срока, старое расписание одновременно превращается в граф | Для одного срока только один владелец, пропуски воспроизводимы | 07, 13 |

## Границы модулей и порядок

| Этап | Ответственность | Результат, принимаемый отдельно |
|---|---|---|
| I · 01–06 | `packages/protocol/src/automation*.ts`, `packages/core/src/automation/`, `packages/core/src/store/automation*.ts` | Локальный граф на примерах, атомарное хранение, проверка доступа, шаги и восстановление |
| II · 07–13 | `apps/luna/src/server/automation/` и интеграция со старым планировщиком | Исполняемый сценарий с файлами, таймерами, сводкой, повтором и доставкой без модели |
| III · 14–20 | Сервисы, модели, профили, MCP, библиотека и ограниченный исполнитель | Подключения проверены на фикстурах, узлы с правами и бюджетом |
| IV · 21–24 | История, отладка, серверные команды, клиент и поток изменений | Доступный трём клиентам протокол с пробой без последствий |
| V · 25–29 | Диалог, Desktop, TUI, Telegram | Один сценарий между клиентами и просмотр конкретной версии |
| VI · 30–32 | Нагрузка, поставки, восстановление и приёмка | Протокол измерений, матрица платформ, пошаговое включение и возврат |

Порядок по умолчанию числовой. Независимые задания можно готовить параллельно после зависимостей, указанных у задачи. Изменения общих точек `app.ts`, `planner.ts`, `index.ts` и генератора схем объединяет один интегратор. Первые реализации используют подставные адаптеры в тестах. В задаче 23 новый обработчик доступен только на тестовом сервере. Включение в пользовательской установке возможно после VI. Перед подключением результатов следующих задач использовать имитации границ в тестах, например при проверке почтового адаптера до интеграции MCP в задаче 18. Если дальнейший код ещё не готов, действие недоступно.

Функции ниже — целевые контракты, типы с предметными именами определяются в указанном модуле и экспортируются вместе с функцией. Для интерфейсов предметных сервисов зависимости БД, часов, политики, модели и адаптеров передаются при создании экземпляра. Сигнатуры показывают методы экземпляров. Проверки `expect` — точные условия для будущих тестовых фикстур. Каждая фикстура вызывает реальный модуль с подменёнными внешними зависимостями.

## I. Контракт и исполнимое ядро

### 01 · Формат версии и портов

Зависит от базовой версии. Создать `packages/protocol/src/automation.ts`, `packages/protocol/src/automation-values.ts`. Изменить `packages/protocol/src/index.ts`. Тест `packages/protocol/test/automation.test.ts`.

Контракт `parseVersion(raw: unknown): AutomationVersion`.

- [ ] В тесте воспроизвести случай «черновик со ссылкой на файл, два источника и неизвестная версия формата». Проверка `expect([valid.schemaVersion, bad.code, unknown.code]).toEqual([1, 'invalid_port', 'unsupported_version'])`.
- [ ] Запустить `bun test packages/protocol/test/automation.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Описать Graph, Node, Edge, InputBinding, Value, Item, Trigger, Run, Grant, BlockDescriptor и типизированные ошибки из A и B. Строгие границы, различимые состояния. Отвергать неизвестное поле и адресат, переданный вместо серверной ссылки. Проверить неизменность пакетов D9.3 на существующих фикстурах.
- [ ] Повторить `bun test packages/protocol/test/automation.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(protocol): define automation version and ports"`.

### 02 · Выражения и поля предыдущих шагов

Зависит от 01. Создать `packages/core/src/automation/expressions.ts`, `packages/core/src/automation/values.ts`. Изменить `packages/core/src/index.ts`. Тест `packages/core/test/automation-expressions.test.ts`.

Контракт `bind(text: string, scope: Scope): Expr | Diagnostic, evaluate(expr: Expr, item: Item): Value`.

- [ ] В тесте воспроизвести случай «переименованный узел сохранил ID, пропавшая сумма отличается от нуля, неоднозначные имена». Проверка `expect([overMillion, missing.code, ambiguous.code]).toEqual([true, 'missing', 'ambiguous'])`.
- [ ] Запустить `bun test packages/core/test/automation-expressions.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Разобрать разрешённые конструкции из раздела 2 в дерево без произвольного вычисления кода. Сохранить ссылку по ID и разницу между подстановкой в строку и целым полем. Для файлов передавать только ссылку. Проверить предел глубины и вложенный текст с буквальными двойными фигурными скобками.
- [ ] Повторить `bun test packages/core/test/automation-expressions.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(core): bind typed automation inputs"`.

### 03 · Проверка и компиляция схемы

Зависит от 01–02. Создать `packages/core/src/automation/compile.ts`, `packages/core/src/automation/catalog.ts`. Изменить `packages/core/src/index.ts`. Тест `packages/core/test/automation-compile.test.ts`.

Контракт `compile(graph: Graph, catalog: Catalog): CompiledGraph | Diagnostic[]`.

- [ ] В тесте воспроизвести случай «ссылка на поле из неподходящей ветки и цикл через два вложенных блока». Проверка `expect(codes.sort()).toEqual(['cycle','unavailable_input'])`.
- [ ] Запустить `bun test packages/core/test/automation-compile.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Разделить рёбра значений и переходов. Проверить типы, достижимость, явные объединения, необязательные поля, выходы, лимиты 256/512/8 и транзитивные зависимости. Вернуть входы, готовность, требования к правам и координаты ошибок. Добавить позитивный граф из 10 договоров.
- [ ] Повторить `bun test packages/core/test/automation-compile.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(core): validate executable automation paths"`.

### 04 · Фоновые права и ограничения установки

Зависит от 01, 03. Создать `apps/luna/src/server/automation/access.ts`, `apps/luna/src/server/automation/review.ts`, `apps/luna/src/server/automation/environment.ts`. Изменить `apps/luna/src/server/run.ts`, `apps/luna/src/server/auth.ts`, `apps/luna/src/server/app.ts`, `apps/luna/src/plugins/policy.ts`, `apps/luna/src/server/planner-delivery.ts`. Тест `apps/luna/test/automation-access.test.ts`.

Контракт `authorize(ctx: AccessContext, effect: EffectRequest): Decision, approve(ticket: Ticket, actor: Actor): Grant`.

- [ ] В тесте воспроизвести случай «повышение прав чата после публикации, повтор чужого подтверждения и полный доступ без сети». Проверка `expect(decisions).toEqual(['ask','deny','deny'])`.
- [ ] Запустить `bun test apps/luna/test/automation-access.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Определить `resolveEnvironment(input: Installation): AutomationEnvironment` до `createApp`, проверки модели, фонового анализа и старта каналов. При `localOnly` запретить внешние подключения до инициализации. В `ensureRunning` сверить профиль и отпечаток политики при повторном подключении, включая управляемую службу. При несовпадении и при старом формате вернуть конфликт до отправки работы. Вычислить пересечение по разделу 9. Отдельно проверить режимы ask, auto, full, ограничения канала и политику подключения. Сохранить ограничения ChannelControl, происхождение, версии доступа к проекту и истории и тему. Связать одноразовое решение с версией и точной операцией, при отзыве сбрасывать ожидающую доставку и видимость образцов. Зафиксировать проверку отсутствия вызовов транспорта.
- [ ] Повторить `bun test apps/luna/test/automation-access.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): constrain background automation grants"`.

### 05 · Хранилище, ревизии, идемпотентность команд

Зависит от 01, 03–04. Создать `packages/core/src/store/automation.ts`, `packages/core/src/store/automation-schema.ts`. Изменить `packages/core/src/store/eventlog.ts`, `packages/core/src/index.ts`. Тест `packages/core/test/automation-store.test.ts`.

Контракт `AutomationStore.publish(input: Publish, grant: Grant): VersionRef, draft(change: DraftPatch): Draft`.

- [ ] В тесте воспроизвести случай «два клиента публикуют одну базовую версию, успешный ответ потерян». Проверка `expect([first.version, replay.version, competing.status]).toEqual([2,2,409])`.
- [ ] Запустить `bun test packages/core/test/automation-store.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Добавить таблицы и индексы B через повторяемую миграцию и фабрику EventLog. Транзакционно проверить ревизии, одноразовый билет и requestId. Повторить открытие БД 0.1.18, отказ до commit, смену тела при том же ключе, удаление сессии, чтение будущей версии без её изменения.
- [ ] Повторить `bun test packages/core/test/automation-store.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(store): persist immutable automation revisions"`.

### 06 · Выполнение и контрольные точки

Зависит от 03–05. Создать `packages/core/src/automation/runner.ts`, `packages/core/src/store/automation-runs.ts`. Изменить `packages/core/src/index.ts`. Тест `packages/core/test/automation-recovery.test.ts`.

Контракт `claim(now: number, worker: string): Lease | null, commitStep(lease: Lease, outcome: Outcome): boolean, recover(now: number): Recovery`.

- [ ] В тесте воспроизвести случай «после 346 из 500 обработанных элементов старый владелец посылает просроченный ответ». Проверка `expect([resumed.length, staleAccepted, currentCount]).toEqual([154,false,500])`.
- [ ] Запустить `bun test packages/core/test/automation-recovery.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Хранить вход, поколения, аренды, счётчики, состояние ветки и продолжение. Включить путь потомка и состояние каждого вызова пачки. Переход в ожидание не создаёт записи об отмене. В одной транзакции принимать результат и создавать следующие шаги. Не удерживать слот при паузе или ожидании. Прогнать ошибку фиксации, повторное восстановление, отмену и запрет нового эффекта при заполнении диска.
- [ ] Повторить `bun test packages/core/test/automation-recovery.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(core): resume durable workflow steps"`.


## II. Триггеры, обработка и совместимость

### 07 · Общие часы и очередь пробуждений

Зависит от 05–06. Создать `apps/luna/src/server/automation/clock.ts`, `packages/core/src/store/automation-waits.ts`. Изменить `apps/luna/src/server/planner.ts`, `packages/protocol/src/schedule-time.ts`. Тест `apps/luna/test/automation-clock.test.ts`.

Контракт `nextWake(now: number): number | null, dispatchDue(now: number, free: number): Wake[]`.

- [ ] В тесте воспроизвести случай «100 спящих схем, сон на трёх сроках, смена местного часа». Проверка `expect([timers, skipped.length, once.length, catchUp.length]).toEqual([1,0,1,3])`.
- [ ] Запустить `bun test apps/luna/test/automation-clock.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Сохранить ближайший срок для «Через», «Каждые», календаря, cron, ожидания и очереди повторов. Объединить с arm, ready и checkClock. Пересчитывать минимум с учётом истечения аренд независимо от лимита, проверить зависший шаг без других пробуждений. Проверить секунды от подтверждения, смену зоны, паузу, заморозку компьютера и повторный запуск процесса. Запустить также bun test apps/luna/test/planner-timer.test.ts packages/protocol/test/schedule-time.test.ts.
- [ ] Повторить `bun test apps/luna/test/automation-clock.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): share scheduling and durable wakeups"`.

### 08 · Приём событий без усечения

Зависит от 05–07. Создать `apps/luna/src/server/automation/sources.ts`, `packages/core/src/store/automation-inbox.ts`. Изменить `apps/luna/src/server/planner.ts`, `apps/luna/src/server/events/files.ts`, `apps/luna/src/server/events/observe.ts`, `apps/luna/src/server/events/web.ts`, `apps/luna/src/server/events/watcher.ts`. Тест `apps/luna/test/automation-inbox.test.ts`.

Контракт `acceptPage(source: SourceRef, page: ObservationPage): BatchProgress, drain(batch: BatchId): RunRef[]`.

- [ ] В тесте воспроизвести случай «две страницы по пять, повтор второй страницы и сбой до сохранения курсора». Проверка `expect([accepted, unique, batchEnds, lost]).toEqual([10,10,1,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-inbox.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Воспроизвести сбой между принятием и drain. Включить подписки D9.4 в Planner.emitEvent под общей транзакцией с обработкой старого владельца. Прочитать сигналы, новые и изменённые файлы, удалённые файлы, таблицы, RSS и страницы до формирования EventPreview. Устойчивый снимок партии и дедупликация при повторе. В первом фрагменте закрепить версию до последней страницы. Публикация между страницами не переводит остаток в новую ветку. Проверить 1 025 файлов, неизменённый ответ сайта, изменение пути и потерю события наблюдателя. Добавить декодирование остатка из снимков D9.3, включая старую запись удаления, `ready`, `detached`, нестабильный файл и очередь `pending` публикаций. Неизвестная версия блокирует преобразование. Сохранить тесты D9.3.
- [ ] Повторить `bun test apps/luna/test/automation-inbox.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): capture item batches before preview"`.

### 09 · Окна и сбор результатов

Зависит от 06–08. Создать `packages/core/src/automation/collect.ts`, `packages/core/src/store/automation-groups.ts`. Изменить `packages/core/src/store/automation.ts`, `packages/core/src/index.ts`. Тест `packages/core/test/automation-collect.test.ts`.

Контракт `acceptMember(ref: GroupRef, item: Item, now: number): GroupState, closeDue(now: number): Continuation[]`.

- [ ] В тесте воспроизвести случай «пять режимов, событие на границе периода и повторное пробуждение после смены версии». Проверка `expect([messages, oldGroup, nextGroup, duplicates]).toEqual([1,3,1,0])`.
- [ ] Запустить `bun test packages/core/test/automation-collect.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Реализовать ключи раздела 1, уникальность участника и закрытие при последней странице с учётом завершения веток. Проверить порог N, неполный остаток, перенос затишья и календарное окно с поддельными часами. В транзакции публикации из 05 проверить блокировку между acceptPage и drain, затем между drain и acceptMember. Проверить пустую и частичную группы, а также строгий режим при непроверенном элементе.
- [ ] Повторить `bun test packages/core/test/automation-collect.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(core): collect results in five durable modes"`.

### 10 · Действия, доставка и неопределённый исход

Зависит от 04–06. Создать `packages/core/src/store/automation-effects.ts`, `apps/luna/src/server/automation/effects.ts`. Изменить `apps/luna/src/server/planner-delivery.ts`, `apps/luna/src/plugins/operations.ts`. Тест `apps/luna/test/automation-effects.test.ts`.

Контракт `submit(effect: EffectRequest, lease: Lease): Promise<Receipt>, reconcile(key: EffectKey): Promise<Receipt>, resolveUnknown(attempt: AttemptRef, decision: OwnerDecision): Resolution`.

- [ ] В тесте воспроизвести случай «обрыв после отправки, ответ старого работника, повтор только неуспешного адресата». Проверка `expect([telegramCalls, localCalls, state]).toEqual([1,1,'unknown'])`.
- [ ] Запустить `bun test apps/luna/test/automation-effects.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Записать намерение до выхода, поддержать чат, локальный баннер и Telegram через адаптер с проверкой привязки. Разделить отказ до отправки, неизвестный исход и подтверждение. Зафиксировать решение владельца «проверено» либо «завершить без повтора» с сохранением исходной квитанции. Проверить ноль вызовов отправки при обоих решениях и невозможность двойного решения одновременно с повтором. Проверить повтор с тем же ключом, отказ при смене чата и обрыв после успешной отправки до записи результата. Регрессия bun test apps/luna/test/planner-delivery.test.ts.
- [ ] Повторить `bun test apps/luna/test/automation-effects.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): reconcile effects and delivery receipts"`.

### 11 · Ветки, циклы и параллельная работа

Зависит от 02–03, 06, 09–10. Создать `packages/core/src/automation/flow.ts`, `packages/core/src/automation/joins.ts`. Изменить `packages/core/src/automation/runner.ts`, `apps/luna/test/automation-effects.test.ts`. Тест `packages/core/test/automation-flow.test.ts`.

Контракт `advance(step: Step, result: Outcome): Transition[], join(state: JoinState, arrival: Arrival): Transition[]`.

- [ ] В тесте воспроизвести случай «ложная ветка, первый и все совпавшие варианты, два конкурентных результата». Проверка `expect([joinAll, firstSuccess, perArrival, unselected]).toEqual([1,1,2,0])`.
- [ ] Запустить `bun test packages/core/test/automation-flow.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Реализовать И/ИЛИ/НЕ, Switch, фильтр, четыре вида цикла, break и continue, маркировку исключённых ветвей и путь итерации. Проверить нулевую длину, проверку до и после, все ошибки, гонку победителей, лимиты 1 000 и 10 000, отсутствие блокировки родителем. Для выхода по готовности ключ включает ветку. В тесте адаптера из 10 считать фактические вызовы в трёх случаях. Проверить `expect(deliveries).toEqual([1,1,2])` через `bun test apps/luna/test/automation-effects.test.ts`.
- [ ] Повторить `bun test packages/core/test/automation-flow.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(core): execute bounded loops and joins"`.

### 12 · Локальные действия и обработка ошибок

Зависит от 08–11. Создать `apps/luna/src/server/automation/local.ts`, `apps/luna/src/server/automation/failures.ts`. Изменить `apps/luna/src/materials/extract.ts`, `apps/luna/src/server/ocr.ts`, `packages/core/src/util/pathlocks.ts`. Тест `apps/luna/test/automation-documents.test.ts`.

Контракт `runLocal(step: Step, ctx: RunContext): Promise<Outcome>, decideFailure(failure: Failure, policy: FailurePolicy): Transition`.

- [ ] В тесте воспроизвести случай «97 из 100, три повреждённых входа и проба повтора». Проверка `expect([state, failed.length, retried.length, priorSends]).toEqual(['partial',3,3,1])`.
- [ ] Запустить `bun test apps/luna/test/automation-documents.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Через Workspace и обработчики материалов реализовать чтение, создание, перемещение, добавление в CSV, форматирование, расчёт и журнал. Повторно использовать PathLocks. OCR только при согласии. Уточнить форматы по спецификации. Все семь стратегий с единой классификацией ошибок и лимитом. Для помощи ИИ передать запрос адаптеру 16. Проверить конфликт версий файла и отсутствие самозапуска от своей записи. Прогнать PDF, DOCX, TXT, CSV и XLSX из приложения 8 к спецификации, равно порогу, неоднозначность суммы и скан с выключенным OCR.
- [ ] Повторить `bun test apps/luna/test/automation-documents.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): process documents with partial recovery"`.

### 13 · Старые расписания и безопасное переключение

Зависит от 05, 07–12. Создать `apps/luna/src/server/automation/legacy.ts`, `packages/core/src/store/automation-cutover.ts`. Изменить `packages/core/src/store/planner.ts`, `apps/luna/src/server/planner.ts`. Тест `apps/luna/test/automation-cutover.test.ts`.

Контракт `projectLegacy(task: ScheduledTask): Draft, convert(id: string, revision: number, grant: Grant): VersionRef`.

- [ ] В тесте воспроизвести случай «переход ровно при наступлении срока, обновление с двух клиентов и повтор после сбоя». Проверка `expect([legacyActive, workflowActive, effectsAtDue, duplicates]).toEqual([0,1,1,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-cutover.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Сначала только отображение. При подтверждённом усложнении использовать транзакцию B и связь истории. Дважды передать один signal ID по разные стороны миграции, ожидать один запуск новой или прежней подписки. Блокировать переход при planner_event_cursors.pending, в том числе после удаления файла, перенести planner_semantic_seen и квитанции до удаления. При пустом верхнем `pending` проверить остатки внутри обоих видов курсора из 08, смену источника при непустой очереди и изменение снимка между подтверждением отмены и переходом. Найти `unknown` старше 25 последних запусков запросом по всей задаче. Применить решения из 10 к D9.3, блокировать старую кнопку повтора после закрытия попытки. Повторить проверку в транзакции переключения. Проверить отдельные последствия ручного запуска в D9.3 и D9.4. Тесты на незавершённую отправку, сигнал, паузу, задержку в секундах, прежнюю группу, rollback до записи и открытие старой версией. Устаревшие команды не могут оживить прежнюю задачу. Прогнать bun test packages/core/test/planner-store.test.ts apps/luna/test/planner-e2e.test.ts apps/luna/test/planner-event-atomic.test.ts.
- [ ] Повторить `bun test apps/luna/test/automation-cutover.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(store): switch legacy rules without duplicate runs"`.


## III. Внешние действия, ИИ и библиотека

### 14 · Разрешённые источники и сервисы

Зависит от 04, 08, 10. Создать `apps/luna/src/server/automation/connections.ts`, `apps/luna/src/server/automation/services.ts`. Изменить `apps/luna/src/server/events/web-http.ts`, `apps/luna/src/offline.ts`. Тест `apps/luna/test/automation-connections.test.ts`.

Контракт `resolveResource(ref: ResourceRef, ctx: AccessContext): Target, invokeService(step: Step, ctx: RunContext): Promise<Outcome>`.

- [ ] В тесте воспроизвести случай «тот же сценарий с публичным адресом, внутренней лентой и локальным файлом в изолированной среде». Проверка `expect([publicCalls, intranetCalls, localRuns]).toEqual([0,0,1])`.
- [ ] Запустить `bun test apps/luna/test/automation-connections.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Сохранить строгие ограничения D9.3. Ввести отдельный тип внутреннего подключения, проверку адресата после перенаправления и отсутствие сети при запрете. Добавить явные адаптеры сайта, API и сопоставления почты и календаря с установленными инструментами. Проверить отсутствие адаптера и разрешённое внутреннее чтение с подставным транспортом.
- [ ] Повторить `bun test apps/luna/test/automation-connections.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): resolve edition aware service connections"`.

### 15 · Резервы и ограничение частоты

Зависит от 05–06, 10. Создать `packages/core/src/store/automation-budgets.ts`, `apps/luna/src/server/automation/budgets.ts`. Изменить `packages/core/src/providers/rategate.ts`, `packages/core/src/providers/retry.ts`. Тест `apps/luna/test/automation-budget.test.ts`.

Контракт `reserve(req: SpendRequest, now: number): Reservation | Delay, settle(id: string, actual: Usage | null): void`.

- [ ] В тесте воспроизвести случай «последний доступный запрос одновременно запрашивают три агента, у одного провайдер повторяет ответ». Проверка `expect([granted, physicalCalls, duplicateSettlements]).toEqual([1,1,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-budget.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Проверить лимиты блока, запуска, схемы за сутки и месяц, общее подключение за минуту и час. Согласовать единый счётчик попыток с адаптером и Retry-After. Отдельные тесты для трёх допустимых физических попыток, неизвестной цены, перезапуска с резервом, смены суток, чата и приоритета ручного запроса. Не менять поведение запросов без графа при отсутствии лимитов.
- [ ] Повторить `bun test apps/luna/test/automation-budget.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(core): reserve workflow budget per provider call"`.

### 16 · Исполнитель и помощник при сбое

Зависит от 02, 08, 12, 15. Создать `apps/luna/src/server/automation/model.ts`, `apps/luna/src/server/automation/model-cache.ts`. Изменить `apps/luna/src/server/events/semantic-filter.ts`, `apps/luna/src/server/events/semantic-model.ts`. Тест `apps/luna/test/automation-model.test.ts`.

Контракт `infer(job: ModelJob, ctx: RunContext): Promise<TypedOutput>`.

- [ ] В тесте воспроизвести случай «288 проверок одного сайта, три новых входа в разные моменты, повтор старого текста». Проверка `expect([providerCalls, checks, toolCalls]).toEqual([3,288,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-model.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Реализовать запрос, анализ, условие по смыслу, классификацию, извлечение, сводку и независимую проверку. Явное сопоставление ID, пакетирование без потерь, строгая схема, ограниченный кеш. Проверить отмену, пустой JSON, повтор с изменённой моделью и запрет переноса кеша между проектами. Восстановление с ИИ доступно только по выбору, с предложением правки без публикации.
- [ ] Повторить `bun test apps/luna/test/automation-model.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): run typed model steps and diagnostics"`.

### 17 · Профили, команды и память

Зависит от 04, 11, 15–16. Создать `apps/luna/src/server/automation/agents.ts`, `apps/luna/src/server/automation/memory.ts`, `apps/luna/src/server/automation/continuations.ts`. Изменить `apps/luna/src/server/runtime.ts`, `apps/luna/src/server/turns.ts`, `apps/luna/src/agent.ts`, `packages/core/src/loop.ts`, `packages/core/src/session.ts`, `packages/core/src/subagents/runner.ts`. Тест `apps/luna/test/automation-agents.test.ts`.

Контракт `runAgent(step: AgentStep, ctx: RunContext): Promise<Outcome>, openMemory(mode: MemoryMode, ctx: RunContext): MemoryView`.

- [ ] В тесте воспроизвести случай «соседние объекты, два запуска одной версии и две разные папки». Проверка `expect([isolatedReads, scopedReads, otherProjectReads, graphChanges]).toEqual([0,1,0,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-agents.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Собрать исполнителя без инструментов, ограниченного агента и оркестратора. Изолированный RunContext передавать всем потомкам, не копируя полномочия чата. Ввести resolveApproval(ticket: Ticket, decision: Decision): RunView, запись продолжения до запроса и освобождение слота. Проверить ожидающее разрешение после двух перезапусков и два нажатия при одном вызове инструмента. В `SubagentRunner` передавать `scope` потомкам. Развести `suspend` и `abandon()` в цикле. В пачке из трёх вызовов потомка сохранить успешный первый, ожидающий второй и ещё не начатый третий. Перезапустить, отозвать права родителя, подтвердить устаревшим билетом. Ожидать ноль новых вызовов, сохранение первой квитанции и отсутствие ложной отмены при паузе. Повторить с действующими правами и проверить порядок и уникальность результатов. Не запускать агентов Telegram через неограниченный локальный путь. Покрыть полномочия дочерних задач, независимое ревью, лимит глубины, три режима памяти, конфликт записи и занятый чат. Запустить bun test apps/luna/test/subagents-e2e.test.ts.
- [ ] Повторить `bun test apps/luna/test/automation-agents.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): scope workflow agents and memory"`.

### 18 · Каталог подключений и инструментов

Зависит от 03–04, 10, 14, 17. Создать `apps/luna/src/server/automation/catalog.ts`, `apps/luna/src/server/automation/tools.ts`. Изменить `apps/luna/src/plugins/runtime.ts`, `apps/luna/src/server/plugins.ts`, `apps/luna/src/extensions/mcp.ts`. Тест `apps/luna/test/automation-catalog.test.ts`.

Контракт `catalog(ctx: AccessContext): BlockDescriptor[], callBound(binding: ToolBinding, input: Value, ctx: RunContext): Promise<Outcome>`.

- [ ] В тесте воспроизвести случай «одинаковое имя инструмента у разных пакетов, поиск без подключения, смена схемы перед исполнением». Проверка `expect([distinctIds, startsOnSearch, callsAfterChange]).toEqual([2,0,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-catalog.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Связать манифесты, прямые MCP и навыки с ревизиями и профилями. Получить параметры метода при подключении, ограничить кеш. Проверить подключение и защиту действия на каждом вызове, требование отдельного подтверждения, отключение и повторное подключение. Использовать mcp-echo-server.ts для формы параметров и типизированного результата. Прогнать bun test apps/luna/test/plugin-offline.test.ts.
- [ ] Повторить `bun test apps/luna/test/automation-catalog.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(plugins): expose bound automation actions"`.

### 19 · Переиспользуемые блоки и импорт

Зависит от 03–05, 18. Создать `packages/protocol/src/automation-library.ts`, `packages/core/src/store/automation-blocks.ts`, `apps/luna/src/server/automation/library.ts`. Изменить `packages/protocol/src/index.ts`, `apps/luna/src/plugins/archive.ts`. Тест `apps/luna/test/automation-library.test.ts`.

Контракт `pack(selection: Selection): BlockDraft, importBlock(input: LocalPackage): BlockDraft, proposeUpgrade(ref: BlockRef, usages: string[]): Draft[]`.

- [ ] В тесте воспроизвести случай «15 схем используют v1, только 2 выбраны для перехода на v2». Проверка `expect([v1After, v2After, changedRunning]).toEqual([13,2,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-library.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Сформировать входы и выходы выделения. Создание из описания, кода и локального импорта приводит к тому же черновику. Добавить проектную и общую область, иконку, описание, категорию, избранное, список использований, сравнение и откат. Проверить цикл зависимостей, отсутствие разрешений, путей и секретов в экспорте и отсутствие запуска при импорте.
- [ ] Повторить `bun test apps/luna/test/automation-library.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(store): version reusable blocks and local packages"`.

### 20 · Код JavaScript и Python в изоляции

Зависит от 04, 10, 19. Создать `apps/luna/src/server/automation/code.ts`, `packages/core/src/platform/automation-sandbox.ts`, `docs/automation-sandbox.md`. Изменить `packages/core/src/platform/process.ts`. Тест `apps/luna/test/automation-code.test.ts`.

Контракт `probeSandbox(language: Language): Capability, executeCode(input: IsolatedJob, signal: AbortSignal): Promise<Value>`.

- [ ] В тесте воспроизвести случай «нет проверенного исполнителя, отменённая задача и обычное преобразование двух чисел». Проверка `expect([unavailable.started, cancelled.children, js.sum, py.sum]).toEqual([false,0,5,5])`.
- [ ] Запустить `bun test apps/luna/test/automation-code.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Отдельно доказать по каждой целевой ОС выбор доступной среды и системной изоляции, отсутствие сети и доступа к проекту, запрет наследования среды, пределы времени, памяти и вывода. Зафиксировать матрицу и доставку зависимостей без загрузок. Подменённый исполнитель покрывает отказ и отмену. Положительные JS и Python выполнить в реальной изоляции каждой ОС на безопасных локальных данных. Не засчитывать тест на недоступность как успешное исполнение.
- [ ] Повторить `bun test apps/luna/test/automation-code.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(platform): isolate automation code on supported hosts"`.


## IV. Журнал, отладка и публичный контракт

### 21 · История, закрепления и лимит диска

Зависит от 05–06, 10, 15. Создать `packages/core/src/store/automation-history.ts`, `packages/core/src/automation/redact.ts`. Изменить `packages/core/src/store/eventlog.ts`. Тест `packages/core/test/automation-history.test.ts`.

Контракт `appendRecord(event: StepRecord): Seq, prune(now: number, limit: number): PruneResult, stats(filter: StatsFilter): Stats`.

- [ ] В тесте воспроизвести случай «виртуальные 500 000 001 байт и полностью занятая закреплениями квота». Проверка `expect([overLimit, pinsLost, liveStepsLost, leakedSecrets]).toEqual([false,0,0,0])`.
- [ ] Запустить `bun test packages/core/test/automation-history.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Реализовать три режима, очистку 14/30/90 дней и года, поиск и фильтры с курсором. Использовать тестовый счётчик байт вместо записи 500 МБ. Проверить срок действия ссылки повтора, статистику затрат и частичных результатов, исключение проб, восстановление счётчика после сбоя, удаление данных чата, запрет просмотра после отзыва прав.
- [ ] Повторить `bun test packages/core/test/automation-history.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(store): cap workflow history and retain active checkpoints"`.

### 22 · Проба, отладчик и остановка

Зависит от 06, 11–12, 16–21. Создать `apps/luna/src/server/automation/debug.ts`, `apps/luna/src/server/automation/fixtures.ts`. Изменить `packages/core/src/automation/runner.ts`. Тест `apps/luna/test/automation-debug.test.ts`.

Контракт `preview(request: PreviewRequest, ctx: AccessContext): Promise<PreviewRun>, control(cmd: RunCommand): RunView`.

- [ ] В тесте воспроизвести случай «проверка, до блока, один шаг, закрепление, смена адресата и выход из пробы». Проверка `expect([liveWrites, sends, cursorAdvances, oldSampleReads, unapprovedCalls]).toEqual([0,0,0,0,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-debug.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Разделить пространства выполнения и образцов. Запретить рабочие адаптеры эффектов в пробе, дать явный выбор модели и разрешённого входа. Поддержать пошаговое выполнение, точки остановки, приостановку, продолжение, отмену, повтор неуспешных объектов и проверку версий. Проверить, что закрепления не влияют на реальный запуск, а пробный расход учитывается.
- [ ] Повторить `bun test apps/luna/test/automation-debug.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): isolate previews and step controls"`.

### 23 · Серверная служба и маршруты

Зависит от 04–22. Создать `packages/protocol/src/automation-api.ts`, `apps/luna/src/server/automation/service.ts`, `apps/luna/src/server/automation/routes.ts`, `apps/luna/src/server/automation/events.ts`. Изменить `packages/protocol/src/index.ts`, `apps/luna/src/server/app.ts`, `apps/luna/src/server/planner.ts`. Тест `apps/luna/test/automation-api.test.ts`.

Контракт `AutomationService.dispatch(ctx: AccessContext, cmd: AutomationCommand): Promise<Reply>, events(after: Seq, ctx: AccessContext): AsyncIterable<AutomationEvent>`.

- [ ] В тесте воспроизвести случай «публикация двумя клиентами, повтор с тем же ключом и восстановление после потери события». Проверка `expect([publish.status, stale.status, invalid.status, duplicateRuns]).toEqual([200,409,422,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-api.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Связать все команды A с авторизацией сервера и сервисами I–IV. Для `legacy` проверить пагинацию препятствий и решений владельца, отказ чужому каналу и конфликт при устаревшей попытке. Реализовать запросы библиотеки, выдачу квитанций и истории, закрытие потока при отзыве и флаг доступности. Встроить старт, восстановление, отключение и глобальную паузу в жизненный цикл существующего Planner. Проверить восстановление снимка с его номером и отсутствие доступа к чужому запуску. Схемы событий отдельны от TurnEvent.
- [ ] Повторить `bun test apps/luna/test/automation-api.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(server): serve versioned automation commands and events"`.

### 24 · Общий клиент, кеш и подписка

Зависит от 23. Создать `packages/client/src/automations.ts`, `packages/react/src/automations-store.ts`, `packages/react/test/automations-store.test.ts`. Изменить `packages/client/src/client.ts`, `packages/client/src/index.ts`, `packages/react/src/index.ts`. Тест `packages/client/test/automations.test.ts`.

Контракт `LunaClient.automations(sessionId: string): AutomationsClient, AutomationsStore.sync(after?: Seq): Promise<void>`.

- [ ] В тесте воспроизвести случай «потеря соединения при публикации, два одинаковых события и прежний сервер». Проверка `expect([requestsWithNewKey, appliedTwice, oldServerEnabled]).toEqual([0,false,false])`.
- [ ] Запустить `bun test packages/client/test/automations.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Реализовать операции A с обработкой устаревшей ревизии, безопасными сообщениями и прерыванием при смене сессии. Снимок и номер менять вместе. Одно подключение на открытую область, закрывать без подписчиков. Проверить отдельно packages/react/test/automations-store.test.ts командой bun test packages/react/test/automations-store.test.ts, включая очистку кеша на отзыв.
- [ ] Повторить `bun test packages/client/test/automations.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(client): synchronize automation state and history"`.


## V. Диалог и клиенты

### 25 · Инструменты для диалога

Зависит от 19, 22–23. Создать `apps/luna/src/extensions/automations.ts`, `apps/luna/src/server/automation/suggestions.ts`. Изменить `apps/luna/src/server/turns.ts`, `apps/luna/src/extensions/schedule-management.ts`, `apps/luna/src/channels/agent.ts`. Тест `apps/luna/test/automation-dialog.test.ts`.

Контракт `propose(intent: Intent, ctx: AccessContext): Promise<DraftReview>, fromTurn(turnId: string, ctx: AccessContext): Promise<Draft>`.

- [ ] В тесте воспроизвести случай «две одноимённые задачи, сложное поручение при полном доступе, изменение из ответа о файле». Проверка `expect([ambiguous.ask, complex.active, fromFile.approved]).toEqual([true,false,false])`.
- [ ] Запустить `bun test apps/luna/test/automation-dialog.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Поддержать поиск по всем страницам, объяснение схемы, новую схему из завершённого диалога, минимальную правку выбора и разбор ошибки. Убрать устаревшее указание о недоступности запуска только при регистрации нового инструмента. Проверить информированное включение, запрос подтверждения при редактировании, отсутствие самоподтверждения, ясное различие ручного запуска и пробы. Сохранить короткое напоминание D9.3.
- [ ] Повторить `bun test apps/luna/test/automation-dialog.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(agent): propose and manage workflows through dialogue"`.

### 26 · Desktop — редактор и каталог

Зависит от 24–25. Создать `apps/desktop/src/renderer/src/views/automation/Editor.tsx`, `apps/desktop/src/renderer/src/views/automation/Graph.tsx`, `apps/desktop/src/renderer/src/views/automation/Catalog.tsx`, `apps/desktop/src/renderer/src/views/automation/Inspector.tsx`, `apps/desktop/src/renderer/src/views/automation/editor.css`. Изменить `apps/desktop/src/renderer/src/views/Planner.tsx`, `apps/desktop/src/renderer/src/views/planner/Details.tsx`. Тест `apps/desktop/test/renderer/automation-editor.test.tsx`.

Контракт `AutomationEditor({store, draftId}: EditorProps): ReactElement, applyEdit(draft: Draft, edit: GraphEdit): Draft`.

- [ ] В тесте воспроизвести случай «вставка между шагами, разветвление с клавиатуры и возврат через конструктор». Проверка `expect([lostEdges, lostFields, connectionStartsOnSearch]).toEqual([0,0,0])`.
- [ ] Запустить `bun test apps/desktop/test/renderer/automation-editor.test.tsx`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] До UI пройти обязательные дизайн-скилы. Подключить черновик к представлениям «Схема» и «Конструктор», палитре с динамическими категориями, избранным и недавними. Реализовать выбор порта, подстановку, выражение, вложенные блоки, undo и redo, перемещение и сохранение координат. Проверить доступность таймеров, адаптацию, обе темы и поиск из пробелов. Регрессия bun test apps/desktop/test/renderer/planner.test.tsx.
- [ ] Повторить `bun test apps/desktop/test/renderer/automation-editor.test.tsx` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(desktop): edit shared workflows and select dynamic blocks"`.

### 27 · Desktop — помощник, журнал и отладка

Зависит от 21–26. Создать `apps/desktop/src/renderer/src/views/automation/Assistant.tsx`, `apps/desktop/src/renderer/src/views/automation/Runs.tsx`, `apps/desktop/src/renderer/src/views/automation/Debugger.tsx`, `apps/desktop/src/renderer/src/views/automation/Library.tsx`. Изменить `apps/desktop/src/renderer/src/components/MessageActions.tsx`, `apps/desktop/src/renderer/src/components/useMessageActions.ts`, `apps/desktop/src/renderer/src/components/ChatSchedules.tsx`. Тест `apps/desktop/test/renderer/automation-debug.test.tsx`.

Контракт `RunDetails({store, runId}: RunProps): ReactElement, DraftReviewPanel({review, onDecision}: ReviewProps): ReactElement`.

- [ ] В тесте воспроизвести случай «пользователь меняет версию после старта, открывает сбой и отклоняет предложенную правку». Проверка `expect([view.version, current.version, extraPublishes]).toEqual([1,2,0])`.
- [ ] Запустить `bun test apps/desktop/test/renderer/automation-debug.test.tsx`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Встроить помощника выделения, карточку согласования, различия, создание из сообщения, библиотеку с массовым выбором и отзыв доступа. Добавить вкладки «Редактор», «Запуски», «Статистика», управление и все режимы раздела 7, выбор памяти, бюджетов и прав. Проверить 97/100, доступную навигацию, пояснения пропусков и конфликты. Пройти critique и polish перед демонстрацией.
- [ ] Повторить `bun test apps/desktop/test/renderer/automation-debug.test.tsx` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(desktop): inspect runs and review workflow changes"`.

### 28 · TUI без Desktop

Зависит от 23–25. Создать `apps/luna/src/tui/management/automations.ts`. Изменить `apps/luna/src/tui/management/index.ts`, `apps/luna/src/tui/management/planner.ts`, `apps/luna/src/commands/management.ts`. Тест `apps/luna/test/automation-tui.test.ts`.

Контракт `automationMenu(host: Host, sessionId: string): Promise<void>`.

- [ ] В тесте воспроизвести случай «узкий SSH-терминал с двумя одноимёнными автоматизациями и конфликтом версии». Проверка `expect([selectedId, hiddenActions, staleOverwrite]).toEqual(['second',0,false])`.
- [ ] Запустить `bun test apps/luna/test/automation-tui.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Связать команды и дерево с тем же клиентом. Реализовать матрицу раздела 8, подтверждения и настройки через терминал, поиск, фильтры и отмену без потери черновика. Не писать напрямую из slash-команды. Проверить восстановление после отключения клиента и отсутствие GUI. Прогнать bun test apps/luna/test/tui-management-flow.test.tsx.
- [ ] Повторить `bun test apps/luna/test/automation-tui.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(tui): control and inspect automations over SSH"`.

### 29 · Telegram и переход между каналами

Зависит от 23–25. Создать `apps/luna/src/channels/automations.ts`, `apps/luna/src/channels/automation-map.ts`. Изменить `apps/luna/src/channels/channel-planner.ts`, `apps/luna/src/channels/commands.ts`, `apps/luna/src/channels/menu.ts`, `apps/luna/src/channels/gateway.ts`, `apps/luna/src/channels/inbox.ts`, `apps/luna/src/channels/telegram.ts`, `apps/luna/src/channels/telegram-store.ts`, `packages/core/src/store/channel.ts`. Тест `apps/luna/test/automation-telegram.test.ts`.

Контракт `handleAutomation(ctx: ChannelContext, action: ChannelAction): Promise<ChannelReply>, renderMap(view: AuthorizedGraph): Promise<Uint8Array>`.

- [ ] В тесте воспроизвести случай «публикация в Desktop после открытия кнопки на телефоне, отзыв привязки, повтор доставки». Проверка `expect([oldButtonApplied, otherOwnerReads, desktopBanners, duplicateMessages]).toEqual([0,0,0,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-telegram.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Меню и постраничные команды по общей матрице, одноразовые кнопки с версией и владельцем, изображение без приватных полей по запросу. Добавить входящий триггер только по явной подписке, исключить эхо и двойную обработку update. В EventLog атомарно принять событие и задания, затем продвинуть курсор delivery.db. До возврата из `Inbox.handle` сохранить части альбома, срок и задания обоим получателям. Проверить обрыв после продвижения offset до загрузки, рестарт в середине альбома, повтор и позднюю часть, потерю доступа и недоступное вложение. Ожидать один разбор исходной группы для каждого назначенного получателя. Смоделировать обрыв с обеих сторон commit и повтор обновления после перезапуска, проверить один вход чата и один автоматизации. Проверить видимость проектов, одновременные правки TUI, отсутствие Telegram в закрытой поставке. Регрессия bun test apps/luna/test/channel-planner.test.ts.
- [ ] Повторить `bun test apps/luna/test/automation-telegram.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(telegram): manage workflows with scoped confirmations"`.


## VI. Нагрузка, закрытая поставка и выпуск

### 30 · Диспетчер ресурсов и измерения

Зависит от 07, 11, 15, 21, 23. Создать `apps/luna/src/server/automation/capacity.ts`, `scripts/ci/automation-bench.ts`. Изменить `apps/luna/src/server/planner.ts`, `apps/luna/src/server/settings.ts`. Тест `apps/luna/test/automation-capacity.test.ts`.

Контракт `capacity(config: Limits, sample: Load): Capacity, admit(job: Job, state: Capacity): Admission`.

- [ ] В тесте воспроизвести случай «три тяжёлых шага заняли слоты, наступил срок напоминания и истекла аренда». Проверка `expect([heavyStarted, delivered, recovered, standbyTimers]).toEqual([3,1,1,1])`.
- [ ] Запустить `bun test apps/luna/test/automation-capacity.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Объединить 1/3/6 и пользовательский лимит, защитить ручной запрос и лёгкую доставку. Проверить 100 спящих схем без работы модели, плавное снижение и возврат лимита при имитации CPU и памяти, взаимный запуск от записи, остановку всех схем. Скрипт bun scripts/ci/automation-bench.ts сравнивает базу и кандидата в изолированных временных профилях. Фиксировать число таймеров, время пробуждений, пиковую память, задержки и размер диска.
- [ ] Повторить `bun test apps/luna/test/automation-capacity.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "perf(server): bound automation concurrency and idle cost"`.

### 31 · Работа с нуля без сети и модели

Зависит от 04, 14–20, 23–30. Создать `apps/desktop/test/renderer/automation-offline.test.tsx`. Изменить `apps/luna/src/server/automation/environment.ts`, `apps/luna/src/offline.ts`, `apps/luna/src/tui/run.tsx`, `apps/desktop/src/renderer/src/views/Wizard.tsx`. Тест `apps/luna/test/automation-offline.test.ts`.

Использует resolveEnvironment из 04. Контракт `openPlannerWithoutModel(ctx: LocalContext): PlannerAccess`.

- [ ] В тесте воспроизвести случай «первый запуск на чистом профиле, внешние ресурсы запрещены, имитация старой записи о внутреннем провайдере». Проверка `expect([outboundRequests, externalProcesses, localSuccess]).toEqual([0,0,true])`.
- [ ] Запустить `bun test apps/luna/test/automation-offline.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Предоставить ручной вход в планировщик без ключа, без создания агента и проверки внешней доступности, инициализировать localOnly раньше подключений. Проверить обычный offline отдельно от строгого localOnly. Проверить чистый старт и сохранённые ключи и подключения, включая фоновый анализ до открытия окна. Имитировать уже работающий обычный сервер той же сборки, занятый сервер и службу со старой записью. Ожидать конфликт без передачи задачи, принудительной остановки и второго писателя. После согласованной смены режима ожидать ноль внешних попыток с первого действия сервера. Проверить обе поставки и явно изолированный режим, внутреннюю модель по Base URL и ключу с подменой транспорта, отсутствие внешних шрифтов, цен, каталога и Telegram. Дополнительно bun test apps/desktop/test/renderer/automation-offline.test.tsx apps/luna/test/offline.test.ts apps/luna/test/plugin-model-policy.test.ts.
- [ ] Повторить `bun test apps/luna/test/automation-offline.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "feat(offline): open deterministic workflows without model setup"`.

### 32 · Сквозная приёмка и возврат

Зависит от 01–31. Создать `apps/desktop/e2e/automation.e2e.ts`, `docs/automations.md`, `docs/superpowers/notes/d9-4-acceptance.md`. Изменить `apps/desktop/playwright.config.ts`, `docs/planner.md`, `docs/chat-channels.md`, `docs/plugins.md`. Тест `apps/luna/test/automation-e2e.test.ts`.

Контракт `exerciseDelivery(fixture: AcceptanceFixture): Promise<AcceptanceReport>`.

- [ ] В тесте воспроизвести случай «ввод из чата, правка в Desktop, проба в TUI, подтверждение владельцем через подставной Telegram, перезапуск». Проверка `expect([publishedVersions, realEffects, previewEffects, repeatedEffects]).toEqual([1,1,0,0])`.
- [ ] Запустить `bun test apps/luna/test/automation-e2e.test.ts`. До правки ожидается отсутствие контракта или несовпадение указанного результата.
- [ ] Добавить `**/automation.e2e.ts` в testMatch проекта e2e. Проверить обнаружение через `bun run --cwd apps/desktop e2e --list` и наличие имени сценария в итоговом отчёте. Использовать реальный локальный сервер на временном профиле. Довести все сценарии приёмки ниже до воспроизводимого результата. В документации указать состояния, ограничения, восстановление, отсутствие облачного исполнения при выключенном сервере. В отчёте зафиксировать версию, ОС, фактические команды, результаты ревью и незакрытые риски отдельно от пройденных проверок.
- [ ] Повторить `bun test apps/luna/test/automation-e2e.test.ts` до PASS, пройти проверки задания и независимое ревью.
- [ ] Зафиксировать `git commit -m "test(automation): verify channel parity and isolated installations"`.


## Проверки этапов и развёртывание

| Этап | Дополнительная команда из корня после последнего задания | Что фиксирует рецензент |
|---|---|---|
| I | `bun test packages/protocol/test packages/core/test/automation-store.test.ts packages/core/test/automation-recovery.test.ts` | Контракт читается после перезапуска, две публикации и два работника не выигрывают одну запись |
| II | `bun test apps/luna/test/planner-events.test.ts apps/luna/test/planner-semantic-pending.test.ts apps/luna/test/planner-timer.test.ts packages/core/test/planner-event.test.ts` | Старые правила, семантическое ожидание и доставка сохранили поведение. В журнале связаны обе истории |
| III | `bun test apps/luna/test/plugin-model-policy.test.ts apps/luna/test/plugin-offline.test.ts apps/luna/test/automation-agents.test.ts apps/luna/test/automation-code.test.ts` | Фактические вызовы соответствуют лимиту, у потомков нет расширения прав, отдельное свидетельство изоляции по каждой ОС |
| IV | `bun test packages/client/test packages/react/test apps/luna/test/automation-api.test.ts` | Нет повторной команды при потере ответа. После отзыва не видно данные другого проекта, включая подписку |
| V | `bun run desktop:e2e` и `bun test apps/luna/test/channel-gateway.test.ts apps/luna/test/tui-management.test.ts` | Чистый профиль, обе темы и узкое окно. Диалог и конструктор не теряют настройки. Устаревшее подтверждение отклоняется |
| VI | `bun run check`, `bun run gen:schema`, `git diff --exit-code -- schema/events.schema.json`, `bun run build`, `bun run smoke` на POSIX, `bun run desktop:e2e` на поддерживаемых платформах | Нет случайной правки TurnEvent. Проверены сборка серверного бинарника, CLI, TUI, Desktop и совместимость. Использовать правила хранения сборок проекта |

### Матрица приёмки

- [ ] На macOS и Windows пройти путь от чистой установки до создания локального детерминированного правила без ключей, закрытия интерфейса, выполнения, повторного открытия и просмотра истории. На Linux пройти тот же серверный путь из TUI через SSH с работающей службой. Протоколировать реальные платформы и архитектуры. На каждой целевой ОС дополнительно проверить реальный системный наблюдатель на временной папке. Создать файл, записать в три приёма, переименовать, удалить, остановить наблюдатель, изменить папку и восстановить наблюдение. Проверить отсутствие частично прочитанных данных, пропусков доступных файлов и дублей после сверки.
- [ ] Сравнить обычную сборку, закрытую с разрешёнными внутренними адресами и полностью изолированную. Локальные тестовые службы только на имитируемых или разрешённых тестовых адресах. Для изоляции наблюдать также DNS и дочерние процессы, не ограничиваться моками HTTP. Наружу должно быть ноль попыток. Проверить обычный и недоступный локальный OCR. Для режима только на устройстве исключить и сохранённую удалённую модель.
- [ ] На одном проекте проверить первичное создание из чата и истории, редактирование на другом клиенте, смену получателя и откат, все три способа условий и оба режима Switch. Файл с командой внутри не даёт согласия. Пользователь видит отказ при просроченной кнопке.
- [ ] Выполнить эталонные 10, 97/100, 346/500, 288/3, 15/2 из спецификации и заданий, включая проверку повторной доставки при обрыве и обновление ровно двух из 15 зависимых схем. Для каждого испытания в отчёте указать ожидаемое и наблюдаемое число объектов, сообщений и запросов. Внешних вызовов с реальным ключом нет.
- [ ] Отдельные доказательства на каждой ОС для JS и Python — положительная обработка, отсутствие внешней сети и секретов, остановка, соблюдение ограничений. Непроверенную платформу явно отметить как незавершённую. Нельзя снимать запрет ради зелёной проверки.
- [ ] До включения собрать на одинаковых машинах по три серии измерений базовой и новой версии с 0 и 100 спящими схемами, активной партией и открытым журналом. Сравнить медиану простоя и памяти, p95 открытия и задержки доставки, число подключений, запросов и таймеров. Предложение для блокировки включения — рост медианы памяти или p95 задержки свыше 15% на сопоставимой нагрузке после повторной серии, отсутствие установленного лимита ресурсов либо нарушение нулевой сетевой активности. Для простоя CPU отдельно учитывать абсолютные значения и погрешность измерения.

### Включение и возврат

1. Разрешить чтение старых правил через проекцию. Снять копию тестовой БД перед миграцией, проверить восстановление на отдельной копии. Без включения автоматизаций запуск приложения не создаёт активных дублей.
2. Включить на временном профиле сначала проверку и пробу, затем реальные локальные шаги тестового проекта и только потом адаптеры с имитаторами. Убедиться, что обычные напоминания продолжают доставляться при полном заполнении очереди. Согласовать фактические показатели после испытаний.
3. При дефекте заблокировать новые работы D9.4, сохранить квитанции и позиции, завершить сверку действий с неясным исходом. Отозвать активные аренды, остановить исполнители. Старые непреобразованные задачи остаются на D9.3. Для преобразованных использовать обратный перенос по разделу B только после подтверждения. Не восстанавливать старый снимок поверх новых квитанций.
4. Итоговое ревью всей ветки свежим агентом. В журнале приёмки связать каждое требование с тестом, ОС и результатом. Согласование продукта, PR и выпуск идут отдельно после завершения работ.
