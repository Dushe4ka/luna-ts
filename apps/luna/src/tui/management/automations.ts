/** Управление только через SDK. Кнопка действует на показанную ревизию, не на последнюю. */
import {
  type AutomationDetails,
  AutomationError,
  type AutomationSave,
  type AutomationSummary,
  type AutomationsClient,
} from "@luna/client";
import {
  AutomationItem,
  type AutomationNode,
  AutomationTrigger,
  type AutomationValidation,
  AutomationVersion,
} from "@luna/protocol";
import { literal } from "../text.ts";
import { type Host, localServer, type Option, UserIssue } from "./host.ts";

type UI = Pick<Host, "pick" | "review" | "input" | "notice">;
const states = {
  draft: "Черновик",
  active: "Включено",
  paused: "Пауза",
  attention: "Нужно решение",
  archived: "Архив",
};
const actions = {
  run: "Запустить сейчас",
  pause: "Приостановить",
  resume: "Возобновить",
  archive: "Удалить в архив",
  rollback: "Вернуть в черновик",
};
const clean = (text: string) => literal(text).replace(/[\n\t\p{Bidi_Control}]/gu, " ");
// Не удаляем символы из редактируемых данных при безопасном отображении.
const json = (value: unknown) =>
  JSON.stringify(value).replace(
    /[\p{Bidi_Control}\p{Cc}]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
const short = (id: string) => clean(id).slice(-6);

function tree(v: AutomationVersion) {
  return v.graph.nodes
    .map((n) => {
      const branches = v.graph.edges
        .filter((e) => e.from.nodeId === n.nodeId)
        .map((e) => `  └ ${e.from.port} → ${e.to.nodeId}.${e.to.port}`);
      return [clean(`${n.nodeId} · ${n.label ?? n.type}`), ...branches.map(clean)].join("\n");
    })
    .join("\n");
}
function describe(d: AutomationDetails) {
  const { definition: a, draft, published } = d;
  const lines = [
    clean(a.title),
    clean(a.automationId),
    `${states[a.state]} · v${a.currentVersion} · r${a.revision}`,
  ];
  if (!draft)
    return [
      ...lines,
      published ? tree(published) : "",
      ...(published ? [json(published)] : []),
    ].join("\n");
  lines.push(`Черновик r${draft.revision} · ${clean(draft.title)}`, tree(draft.content));
  return [...lines, ...changes(published, draft.content)].join("\n");
}

function changes(published: AutomationVersion | null, next: AutomationVersion) {
  const lines: string[] = [];
  const previous = new Map(published?.graph.nodes.map((n) => [n.nodeId, n]));
  for (const n of next.graph.nodes) {
    const old = previous.get(n.nodeId);
    if (!old || json(old) !== json(n))
      lines.push(...(old ? [`− ${json(old)}`] : []), `+ ${json(n)}`);
    previous.delete(n.nodeId);
  }
  for (const n of previous.values()) lines.push(`− ${json(n)}`);
  for (const [label, before, after] of [
    ["Связи", published?.graph.edges, next.graph.edges],
    ["Настройки", published?.settings, next.settings],
    ["Права и получатели", published?.permissions, next.permissions],
    ["Зависимости", published?.dependencies, next.dependencies],
  ] as const) {
    if (json(before ?? null) !== json(after))
      lines.push(label, ...(before ? [`− ${json(before)}`] : []), `+ ${json(after)}`);
  }
  return lines;
}

async function editJson(h: UI, label: string, initial: unknown) {
  let value = json(initial);
  for (;;) {
    const text = await h.input(label, value, "JSON · без ключей и паролей");
    if (text === null) return;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      h.notice("Проверьте формат JSON.");
      value = text;
    }
  }
}

async function editNode(h: UI, v: AutomationVersion, n: AutomationNode) {
  const field = await h.pick(clean(n.nodeId), [
    ["show", "Параметры"],
    ["config", "Настроить"],
    ["inputs", "Входные данные"],
    ["label", "Название шага"],
    ["connect", "Соединить"],
    ["disconnect", "Разъединить"],
    ["delete", "Удалить шаг"],
  ]);
  if (field === "show") await h.review("Шаг", json(n));
  if (field === "label") {
    const text = await h.input("Название шага", n.label ?? n.type);
    if (text) n.label = text;
  }
  if (field === "config" || field === "inputs") {
    const value = await editJson(h, field, n[field]);
    if (value !== undefined) Object.assign(n, { [field]: value });
  }
  if (field === "delete" && (await h.review("Удалить шаг и связи?", clean(n.nodeId), "Удалить"))) {
    v.graph.nodes = v.graph.nodes.filter((x) => x !== n);
    v.graph.edges = v.graph.edges.filter(
      (e) => e.from.nodeId !== n.nodeId && e.to.nodeId !== n.nodeId,
    );
  }
  if (field === "disconnect") {
    const rows: Option[] = [];
    v.graph.edges.forEach((e, i) => {
      if (e.from.nodeId === n.nodeId)
        rows.push([String(i), clean(`${e.from.port} → ${e.to.nodeId}.${e.to.port}`)]);
    });
    if (!rows.length) return h.notice("Нет исходящих связей.");
    const i = await h.pick("Убрать связь", rows);
    if (i !== null) v.graph.edges.splice(Number(i), 1);
  }
  if (field === "connect") {
    const to = await h.pick(
      "Следующий шаг",
      v.graph.nodes.map((x) => [x.nodeId, clean(`${x.nodeId} · ${x.type}`)]),
    );
    if (!to) return;
    const output = await h.input("Выход", "out");
    if (!output) return;
    const input = await h.input("Вход", "in");
    if (input)
      v.graph.edges.push({
        from: { nodeId: n.nodeId, port: output },
        to: { nodeId: to, port: input },
      });
  }
}

// После конфликта повторяем только чтение. Отмена оставляет правки в редакторе.
async function readConflict(h: UI, api: AutomationsClient, id: string) {
  for (;;) {
    try {
      return await api.details(id);
    } catch (error) {
      if (!(error instanceof AutomationError)) throw error;
      const retry = await h.review(
        "Не удалось сравнить версии",
        `${error.message} Ваши правки остались в редакторе.`,
        "Повторить чтение",
      );
      if (!retry) return;
    }
  }
}

/** Сбой транспорта не закрывает редактор. Подтверждение публикации не переносится. */
async function saveDraft(h: UI, api: AutomationsClient, input: AutomationSave, draftId?: string) {
  for (;;) {
    try {
      return draftId ? await api.updateDraft(draftId, input) : await api.createDraft(input);
    } catch (error) {
      if (!(error instanceof AutomationError)) throw error;
      if (error.status === 409 && input.automationId) {
        const latest = await readConflict(h, api, input.automationId);
        if (!latest) return;
        const fork = await h.review(
          "Черновик изменился",
          [
            latest.draft
              ? `На сервере (−) · черновик r${latest.draft.revision} · ${clean(latest.draft.title)}`
              : `На сервере (−) · v${latest.definition.currentVersion} · ${clean(latest.definition.title)}`,
            `Ваш вариант (+) · ${clean(input.title)}`,
            tree(input.content),
            ...changes(latest.draft?.content ?? latest.published, input.content),
            "Сохранить свой вариант отдельным сценарием? Опубликованная версия не изменится.",
          ].join("\n"),
          "Создать копию",
        );
        if (!fork) return;
        input = {
          title: input.title,
          content: input.content,
          requestId: crypto.randomUUID(),
          baseVersion: 0,
          expectedRevision: 0,
          expectedDraftRevision: 0,
        };
        draftId = undefined;
        continue;
      }
      if (!error.status && !error.code) {
        if (
          await h.review("Нет ответа", "Запись могла пройти. Повторить тот же запрос?", "Повторить")
        )
          continue;
      } else await h.review("Проверьте черновик", error.message);
      return;
    }
  }
}

async function edit(h: UI, api: AutomationsClient, d?: AutomationDetails) {
  const a = d?.definition,
    draft = d?.draft;
  let title = draft?.title ?? a?.title ?? (await h.input("Название сценария"));
  if (!title) return;
  let v: AutomationVersion = structuredClone(
    draft?.content ??
      d?.published ?? {
        schemaVersion: 1,
        settings: {},
        dependencies: [],
        permissions: [],
        graph: {
          nodes: [{ nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} }],
          edges: [],
        },
      },
  );
  let dirty = !d;
  let pending: string | undefined;
  for (;;) {
    const choice = await h.pick(`Черновик · ${clean(title).slice(0, 16)}`, [
      ["save", "Сохранить черновик"],
      ["tree", "Схема"],
      ["name", "Название"],
      ["add", "Добавить блок"],
      ["notify", "Сообщение в чат"],
      ["settings", "Настройки"],
      ["source", "Схема в JSON"],
      ...v.graph.nodes.map(
        (n, i) => [`node:${i}`, clean(`${n.nodeId} · ${n.label ?? n.type}`)] as const,
      ),
    ]);
    if (!choice) {
      if (
        !dirty ||
        (await h.review("Выйти без сохранения?", "Последние правки будут потеряны.", "Выйти"))
      )
        return;
      continue;
    }
    if (choice === "save") {
      const input = {
        requestId: pending ?? crypto.randomUUID(),
        ...(a ? { automationId: a.automationId } : {}),
        baseVersion: draft?.baseVersion ?? a?.currentVersion ?? 0,
        expectedRevision: a?.revision ?? 0,
        expectedDraftRevision: draft?.revision ?? 0,
        title,
        content: v,
      };
      const saved = await saveDraft(h, api, input, draft?.draftId);
      if (saved) {
        h.notice(`Черновик сохранён · r${saved.revision}`);
        return saved.automationId;
      }
      pending = input.requestId;
      continue;
    }
    if (choice === "tree") {
      await h.review("Схема", tree(v));
      continue;
    }
    if (choice === "name") {
      const value = await h.input("Название", title);
      if (value && value !== title) {
        pending = undefined;
        title = value;
        dirty = true;
      }
      continue;
    }
    const copy = structuredClone(v);
    let next: unknown = copy;
    if (choice === "notify") {
      const text = await h.input("Сообщение в этот чат");
      if (!text) continue;
      const last = copy.graph.nodes.at(-1);
      const nodeId = `notify-${crypto.randomUUID().slice(0, 8)}`;
      copy.graph.nodes.push({
        nodeId,
        type: "notify",
        version: 1,
        config: { target: "chat", text },
        inputs: {},
      });
      if (last)
        copy.graph.edges.push({
          from: { nodeId: last.nodeId, port: "out" },
          to: { nodeId, port: "in" },
        });
    }
    if (choice === "add") {
      const cards = await api.catalog();
      const i = await h.pick(
        "Каталог блоков",
        cards.map((c, i) => [
          String(i),
          clean(`${(c.unavailable ? "× " : "") + c.title} · ${c.category}`),
        ]),
      );
      if (i === null) continue;
      const card = cards[Number(i)];
      if (!card) continue;
      if (card.unavailable) {
        await h.review("Блок недоступен", clean(card.unavailable));
        continue;
      }
      const nodeId = await h.input("ID шага", `${card.type}-${v.graph.nodes.length + 1}`);
      if (!nodeId) continue;
      if (copy.graph.nodes.some((n) => n.nodeId === nodeId)) {
        h.notice("Этот ID уже занят.");
        continue;
      }
      const last = copy.graph.nodes.at(-1);
      copy.graph.nodes.push({
        nodeId,
        type: card.type,
        version: card.version,
        config: {},
        inputs: {},
      });
      if (
        last &&
        !card.trigger &&
        (await h.review("Соединить шаги?", clean(`${last.nodeId} → ${nodeId}`), "Соединить"))
      )
        copy.graph.edges.push({
          from: { nodeId: last.nodeId, port: "out" },
          to: { nodeId, port: "in" },
        });
    }
    if (choice === "source") next = await editJson(h, "Схема", v);
    if (choice === "settings") {
      const key = await h.pick("Настройки", [
        ["maxConcurrent", "Одновременные запуски"],
        ["history", "История"],
        ["miss", "При пропуске"],
        ["zone", "Часовой пояс"],
        ["profileId", "Профиль"],
      ]);
      if (!key) continue;
      const value =
        key === "history"
          ? await h.pick("История", [
              ["minimal", "Минимальная"],
              ["balanced", "Обычная"],
              ["full", "Полная"],
            ])
          : key === "miss"
            ? await h.pick("При пропуске", [
                ["skip", "Пропустить"],
                ["once", "Один раз"],
                ["queue", "В очередь"],
              ])
            : await h.input(
                key === "zone"
                  ? "Часовой пояс IANA"
                  : key === "profileId"
                    ? "ID профиля"
                    : "Число запусков · 1, 3, 6 или своё",
                String(copy.settings[key as keyof typeof copy.settings] ?? ""),
              );
      if (value)
        Object.assign(copy.settings, { [key]: key === "maxConcurrent" ? Number(value) : value });
    }
    if (choice.startsWith("node:")) {
      const n = copy.graph.nodes[Number(choice.slice(5))];
      if (n) await editNode(h, copy, n);
    }
    if (next === undefined) continue;
    const parsed = AutomationVersion.safeParse(next);
    if (!parsed.success) {
      h.notice("Проверьте параметры. Правка не применена.");
      continue;
    }
    if (JSON.stringify(v) !== JSON.stringify(parsed.data)) {
      dirty = true;
      pending = undefined;
    }
    v = parsed.data;
  }
}

function diagnostics(result: AutomationValidation) {
  return [
    result.valid ? "Проверка пройдена" : "Есть ошибки",
    ...result.issues.map((i) => [i.nodeId, i.field, i.code].filter(Boolean).join(" · ")),
    `Шаги · ${result.steps.join(" → ")}`,
    `Требования · ${result.requirements.join(", ") || "нет"}`,
  ]
    .map(clean)
    .join("\n");
}

const statusNames = new Map(
  Object.entries({
    ok: "Выполнено",
    succeeded: "Выполнено",
    running: "В работе",
    paused: "Пауза",
    ready: "В очереди",
    waiting: "Ожидание",
    cancelled: "Отменён",
    failed: "Ошибка",
    partial: "Частично",
    uncertain: "Итог неизвестен",
    skipped: "Пропущен",
  }),
);
const statusName = (s: string) => statusNames.get(s) ?? clean(s);
const controls = {
  pause: "Приостановить",
  resume: "Продолжить",
  step: "Выполнить шаг",
  cancel: "Отменить запуск",
  retry: "Повторить шаг",
};

async function runMenu(
  h: UI,
  api: AutomationsClient,
  id: string,
  runId: string,
  currentVersion: number,
) {
  const run = await api.runDetails(id, runId);
  const { version, status } = run;
  const uncertain = run.active.filter((s) => s.status === "uncertain");
  const body = [
    clean(runId),
    `v${version} · ${statusName(status)}`,
    new Date(run.startedAt).toLocaleString("ru"),
    `Успешно · ${run.succeeded} из ${run.total}`,
    `Ошибки · ${run.failed} · Пропуски · ${run.skipped}`,
    ...(run.finishedAt === null ? [] : [`Длительность · ${run.finishedAt - run.startedAt} мс`]),
    ...run.active.map((s) => clean(`${s.nodeId} · ${statusName(s.status)}`)),
    ...(uncertain.length
      ? ["Проверьте результат у получателя. Сверка не повторяет действие."]
      : []),
  ].join("\n");
  const options: Option[] = [
    ["details", "Сводка"],
    ["steps", "Шаги и результаты"],
  ];
  if (
    uncertain.length &&
    version === currentVersion &&
    run.finishedAt === null &&
    status !== "paused"
  )
    options.push(["resolve", "Сверить исход"]);
  if (status === "paused") options.push(["resume", controls.resume], ["step", controls.step]);
  if (["ready", "running", "waiting"].includes(status)) options.push(["pause", controls.pause]);
  if (["ready", "running", "paused", "waiting"].includes(status))
    options.push(["cancel", controls.cancel]);
  if (["partial", "failed"].includes(status) && version === currentVersion)
    options.push(["retry", controls.retry]);
  const key = await h.pick(`Запуск v${version} · ${statusName(status)}`, options);
  if (!key) return;
  if (key === "details") {
    await h.review("Запуск", body);
    return;
  }
  if (key === "resolve") {
    const selected = await h.pick(
      "Сверить исход шага",
      uncertain.map((s) => [s.stepId, clean(`№${s.attempt} · ${short(s.stepId)} · ${s.nodeId}`)]),
    );
    const step = uncertain.find((s) => s.stepId === selected);
    if (!step) return;
    const decision = await h.pick("Результат у получателя", [
      ["verified", "Доставлено, я проверил"],
      ["abandon", "Завершить без повтора"],
    ]);
    if (decision !== "verified" && decision !== "abandon") return;
    const verified = decision === "verified";
    const confirmed = await h.review(
      verified ? "Подтвердить доставку?" : "Завершить без повтора?",
      [
        clean(`Запуск ${runId} · v${version}`),
        clean(`Шаг ${step.nodeId} · попытка ${step.attempt}`),
        clean(step.stepId),
        verified
          ? "Если вы проверили доставку, отметьте шаг как выполненный."
          : "Шаг будет пропущен. Исход останется неподтверждённым.",
        "Повторной отправки не будет.",
      ].join("\n"),
      verified ? "Подтвердить" : "Завершить",
    );
    if (!confirmed) return;
    await api.control(id, runId, {
      action: "resolve",
      version,
      stepId: step.stepId,
      attempt: step.attempt,
      decision,
    });
    h.notice(verified ? "Доставка подтверждена." : "Исход не подтверждён. Шаг пропущен.");
    return;
  }
  if (key === "steps" || key === "retry") {
    let page: Pick<typeof run, "items" | "next"> = run;
    for (;;) {
      const steps = page.items.filter((s) => key === "steps" || s.status === "failed");
      const rows: Option[] = steps.map((s) => [
        `step:${s.seq}`,
        clean(`${s.nodeId} · ${statusName(s.status)} · №${s.attempt}`),
      ]);
      if (page.next) rows.push(["more", "Ещё шаги"]);
      if (!rows.length) return h.notice("Подходящие шаги не сохранены.");
      const selected = await h.pick("Выберите шаг", rows);
      if (!selected) return;
      if (selected === "more" && page.next) {
        page = await api.history(id, { runId, before: page.next });
        continue;
      }
      const step = steps.find((s) => `step:${s.seq}` === selected);
      if (!step || step.version !== version) return;
      if (key === "steps") {
        await h.review(
          clean(step.nodeId),
          [
            `v${version} · ${statusName(step.status)} · попытка ${step.attempt}`,
            `Время · ${step.durationMs ?? "—"} мс · токены ${step.tokens ?? "—"}`,
            `Стоимость · ${step.cost == null ? "неизвестна" : `$${step.cost}`}`,
            ...(step.error ? [clean(step.error)] : []),
            ...(step.input !== undefined ? ["Вход", json(step.input)] : []),
            ...(step.output !== undefined ? ["Выход", json(step.output)] : []),
          ].join("\n"),
        );
        continue;
      }
      const original = step.replay;
      const mode = original
        ? await h.pick("Повтор шага", [
            ["same", "Проверить исходный вход"],
            ["replace", "Задать новый вход"],
          ])
        : "replace";
      if (!mode) return;
      const value = await editJson(
        h,
        mode === "same" ? "Сверьте исходный вход" : "Новый вход шага",
        {
          id: original?.ref ?? "example",
          version: original?.version ?? 1,
          fields: step.input ?? {},
        },
      );
      if (value === undefined) return;
      const parsed = AutomationItem.safeParse(value);
      if (!parsed.success) return h.notice("Проверьте входные данные шага.");
      if (
        !(await h.review(
          mode === "same" ? "Повторить шаг?" : "Повторить с новым входом?",
          [
            body,
            clean(step.nodeId),
            json(parsed.data),
            "Будет создан отдельный рабочий запуск.",
          ].join("\n"),
          "Повторить",
        ))
      )
        return;
      const result = await api.control(id, runId, {
        action: "retry",
        version,
        ...(mode === "replace" ? { replaceStep: step.stepId } : {}),
        items: [parsed.data],
      });
      h.notice(`Новый запуск · ${short(result.runId)}`);
      return;
    }
  }
  if (key !== "pause" && key !== "resume" && key !== "step" && key !== "cancel") return;
  if (!(await h.review(`${controls[key]}?`, body, controls[key]))) return;
  const result = await api.control(id, runId, { action: key, version });
  h.notice(statusName(result.status));
}

async function history(h: UI, api: AutomationsClient, id: string, currentVersion: number) {
  let search = "",
    nodeId = "",
    before: number | undefined;
  for (;;) {
    const page = await api.runHistory(id, {
      ...(before ? { before } : {}),
      ...(search ? { search } : {}),
      ...(nodeId ? { nodeId } : {}),
    });
    const options: Option[] = [
      ["stats", "Статистика сценария"],
      ["search", "Поиск по запускам"],
      ["node", "Фильтр по ID шага"],
    ];
    if (search || nodeId || before) options.push(["reset", "Сбросить фильтры"]);
    for (const r of page.items)
      options.push([
        `run:${r.runId}`,
        clean(`v${r.version} · ${short(r.runId)} · ${statusName(r.status)}`),
      ]);
    if (page.next) options.push(["more", "Ещё запуски"]);
    const choice = await h.pick(page.items.length ? "История" : "Нет запусков", options);
    if (!choice) return;
    if (choice === "more") {
      before = page.next;
      continue;
    }
    if (choice === "reset") {
      search = nodeId = "";
      before = undefined;
      continue;
    }
    if (choice === "node" || choice === "search") {
      const value = await h.input(
        choice === "node" ? "ID шага" : "Поиск",
        choice === "node" ? nodeId : search,
      );
      if (value !== null) {
        if (choice === "node") nodeId = value;
        else search = value;
        before = undefined;
      }
      continue;
    }
    if (choice === "stats") {
      const s = await api.stats(id);
      await h.review(
        "Статистика",
        [
          `Запуски · ${s.runs} · успешно ${s.ok} · частично ${s.partial}`,
          `Объекты · ${s.objects}`,
          `Среднее время · ${s.averageMs ?? "—"} мс`,
          `Токены · ${s.tokens}`,
          `Известная стоимость · $${s.cost} · пробы $${s.previewCost}`,
          `Без цены · ${s.unknown}`,
          ...s.errors.map(([code, n]) => clean(`${code} · ${n}`)),
          ...s.slow.map((t) => clean(`${t.nodeId} · ${t.ms} мс`)),
        ].join("\n"),
      );
      return;
    }
    if (choice.startsWith("run:")) return runMenu(h, api, id, choice.slice(4), currentVersion);
  }
}

async function debug(
  h: UI,
  api: AutomationsClient,
  d: AutomationDetails,
  mode: "preview" | "debug",
) {
  const { definition: a, draft, published } = d;
  const content = draft?.content ?? published;
  if (!content) return;
  const ref = draft
    ? { version: draft.baseVersion, draftRevision: draft.revision }
    : { version: a.currentVersion };
  const nodes: Option[] = content.graph.nodes.map((n) => [
    n.nodeId,
    clean(`${n.nodeId} · ${n.label ?? n.type}`),
  ]);
  const triggers = content.graph.nodes.filter(
    (n) => AutomationTrigger.safeParse({ nodeId: n.nodeId, type: n.type }).success,
  );
  const source =
    triggers.length > 1
      ? await h.pick(
          "Событие для пробы",
          triggers.map((n) => [n.nodeId, clean(n.nodeId)]),
        )
      : undefined;
  if (source === null) return;
  const action =
    mode === "preview"
      ? "run"
      : await h.pick("Проба без последствий", [
          ["run", "Вся схема"],
          ["until", "До шага"],
          ["step", "По шагам"],
          ["block", "Один блок"],
        ]);
  if (action !== "run" && action !== "until" && action !== "step" && action !== "block") return;
  const target =
    action === "until" || action === "block" ? await h.pick("Выберите шаг", nodes) : undefined;
  if (target === null) return;
  const id = a.automationId;
  let trial = await api.debug(id, {
    ...ref,
    action,
    ...(source ? { source } : {}),
    ...(target ? { target } : {}),
  });
  try {
    for (;;) {
      const options: Option[] = [];
      if (trial.status === "paused")
        options.push(["step", "Следующий шаг"], ["resume", "Продолжить"]);
      options.push(["exit", "Завершить пробу"]);
      for (const [i, s] of trial.steps.entries())
        options.push([
          `step:${i}`,
          clean(`${s.nodeId} · ${s.simulated ? "имитация" : "результат"}`),
        ]);
      const key = await h.pick(
        trial.next ? `Далее · ${clean(trial.next)}` : `Проба · ${trial.steps.length} шагов`,
        options,
      );
      if (!key || key === "exit") return;
      if (key === "step" || key === "resume")
        trial = await api.debug(id, { ...ref, id: trial.id, action: key });
      if (key.startsWith("step:")) {
        const step = trial.steps[Number(key.slice(5))];
        if (step) await h.review(clean(step.nodeId), json(step.value));
      }
    }
  } finally {
    await api
      .debug(id, { ...ref, id: trial.id, action: "exit" })
      .catch(() => h.notice("Сервер закроет пробу по таймеру."));
  }
}

async function inspect(h: UI, api: AutomationsClient, id: string) {
  let d = await api.details(id);
  for (;;) {
    const { definition: a, draft, published } = d;
    const options: Option[] = [["tree", "Схема и изменения"]];
    if (a.state !== "archived") {
      options.push(["edit", "Изменить черновик"]);
      if (draft) {
        options.push(["validate", "Проверить"]);
        if (a.state !== "attention") options.push(["preview", "Проба всей схемы"]);
        options.push(["publish", "Включить"]);
      }
      if ((draft || published) && a.state !== "attention")
        options.push(["debug", "Пошаговая проба"]);
      if (published)
        options.push(
          ["run", actions.run],
          a.state === "paused" ? ["resume", actions.resume] : ["pause", actions.pause],
          ["archive", actions.archive],
        );
    }
    options.push(["history", "История и статистика"], ["versions", "Версии и откат"]);
    const key = await h.pick(
      `v${a.currentVersion} · ${short(id)} · ${clean(a.title).slice(0, 12)}`,
      options,
    );
    if (!key) return;
    try {
      if (key === "tree") await h.review("Схема", describe(d));
      if (key === "edit") {
        const savedId = await edit(h, api, d);
        if (savedId) id = savedId;
      }
      if (key === "history") await history(h, api, id, a.currentVersion);
      if (key === "debug" || key === "preview") await debug(h, api, d, key);
      if (draft && (key === "validate" || key === "publish")) {
        const ref = {
          automationId: id,
          expectedRevision: draft.definitionRevision,
          baseVersion: draft.baseVersion,
          expectedDraftRevision: draft.revision,
        };
        const result = await api.validate(draft.draftId, ref);
        const telegramRevision = result.telegram?.revision;
        const recipients = result.telegram
          ? `Уведомления в Telegram · ${result.telegram.recipients.map(clean).join(", ")}\n`
          : "";
        const body = diagnostics(result);
        if (key !== "publish" || !result.valid) await h.review("Проверка", recipients + body);
        else if (
          await h.review(
            "Включить сценарий?",
            recipients +
              describe(d) +
              "\n" +
              body +
              "\nРасходы зависят от шагов. Незавершённые группы могут помешать публикации.",
            "Включить",
          )
        ) {
          const version = await api.publish(draft.draftId, {
            ...ref,
            ...(telegramRevision && { telegramRevision }),
            confirmed: true,
            requestId: crypto.randomUUID(),
          });
          h.notice(`Включена версия ${version.version}`);
        }
      }
      let fromVersion: number | undefined;
      if (key === "versions") {
        const versions = await api.versions(id);
        if (!versions.length) {
          h.notice("Нет опубликованных версий.");
          continue;
        }
        const selected = await h.pick(
          "Версии",
          versions.map((v) => [String(v.version), clean(`v${v.version} · ${v.title}`)]),
        );
        const v = versions.find((v) => String(v.version) === selected);
        if (!v) continue;
        if (draft || a.state === "archived" || v.version === a.currentVersion) {
          await h.review(
            `Версия ${v.version}`,
            `${clean(v.title)}\n${new Date(v.createdAt).toLocaleString("ru")}`,
          );
          continue;
        }
        fromVersion = v.version;
      }
      if (
        key === "pause" ||
        key === "resume" ||
        key === "archive" ||
        key === "run" ||
        fromVersion !== undefined
      ) {
        const action =
          key === "pause" || key === "resume" || key === "archive" || key === "run"
            ? key
            : "rollback";
        const label = actions[action] + (fromVersion ? ` v${fromVersion}` : "");
        if (
          !(await h.review(
            `${label}?`,
            [
              clean(a.title),
              clean(id),
              `Опубликовано · v${a.currentVersion}`,
              published ? tree(published) : "",
              action === "run" ? "Рабочий запуск с реальными последствиями." : "",
            ].join("\n"),
            label,
          ))
        )
          continue;
        await api.action(id, {
          action,
          requestId: crypto.randomUUID(),
          expectedRevision: a.revision,
          ...(fromVersion ? { fromVersion } : {}),
        });
        h.notice(`Готово · ${label}`);
        if (action === "archive") return;
      }
    } catch (error) {
      if (!(error instanceof AutomationError)) throw error;
      if (error.status !== 409) {
        await h.review(
          "Действие не выполнено",
          [error.message, error.nodeId, error.field].filter(Boolean).join(" · "),
        );
        if (!error.status) return;
        continue;
      }
      const fresh = await api.details(id);
      await h.review(
        "Данные изменились",
        describe(d) +
          "\n\nТеперь\n" +
          describe(fresh) +
          "\nПроверьте заново. Подтверждение не повторено.",
      );
      d = fresh;
      continue;
    }
    d = await api.details(id);
  }
}

export async function automationMenu(h: Host, sessionId: string): Promise<void> {
  if (!localServer(h.client.baseUrl) || h.sessionId !== sessionId)
    throw new UserIssue("Откройте нужный чат на локальном сервере.");
  const api = h.client.automations(sessionId);
  let search = "",
    filter = "all";
  for (;;) {
    try {
      const items: AutomationSummary[] = [];
      const seen = new Set<string>();
      let offset = 0;
      let seq: number | undefined;
      for (;;) {
        const page = await api.snapshot({ search, offset });
        if (seq !== undefined && seq !== page.seq)
          throw new AutomationError("Список изменился. Обновите его.", { status: 409 });
        seq = page.seq;
        for (const item of page.items) {
          if (seen.has(item.automationId))
            throw new AutomationError("Список изменился. Обновите его.", { status: 409 });
          seen.add(item.automationId);
          items.push(item);
        }
        offset += page.items.length;
        if (page.items.length < 50) break;
      }
      const rows = items.filter((x) => filter === "all" || x.state === filter);
      const key = await h.pick(`Сценарии · ${rows.length}`, [
        ["new", "Создать сценарий"],
        ["search", `Поиск · ${clean(search)}`],
        ["filter", `Фильтр · ${states[filter as keyof typeof states] ?? "Все"}`],
        ...(search || filter !== "all" ? [["reset", "Сбросить фильтры"] as const] : []),
        ["refresh", "Обновить"],
        ...rows.map(
          (a, i) =>
            [
              `id:${a.automationId}`,
              clean(`${i + 1} · ${short(a.automationId)} · ${a.title} · ${states[a.state]}`),
            ] as const,
        ),
      ]);
      if (!key) return;
      if (key === "new") {
        const id = await edit(h, api);
        if (id) await inspect(h, api, id);
      }
      if (key === "reset") {
        search = "";
        filter = "all";
      }
      if (key === "search") search = (await h.input("Поиск по названию", search)) ?? search;
      if (key === "filter")
        filter =
          (await h.pick(
            "Состояние",
            [["all", "Все"], ...(Object.entries(states) as Option[])],
            filter,
          )) ?? filter;
      if (key.startsWith("id:")) await inspect(h, api, key.slice(3));
    } catch (error) {
      if (!(error instanceof AutomationError)) throw error;
      if (error.status === 404) {
        h.notice("Сценарии недоступны для этого чата.");
        return;
      }
      if (
        !(await h.review("Обновить список?", `${error.message} Запись не повторяется.`, "Обновить"))
      )
        return;
    }
  }
}
