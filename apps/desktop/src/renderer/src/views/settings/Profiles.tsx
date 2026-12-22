/** @jsxImportSource react */

import { type LunaClient, ServerError } from "@luna/client";
import type {
  ComponentRef,
  LeadProfile,
  PluginCard,
  ProfileCard,
  ProfileCatalog,
  ProfileEdit,
  ProfileRef,
  ProfileSpec,
} from "@luna/protocol";
import { PortableProfile } from "@luna/protocol";
import { usePlugins } from "@luna/react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LunaBridge } from "../../../../shared/bridge.ts";
import { Icon } from "../../components/Icon.tsx";
import { ProfileAvatar, profileAvatarIndex } from "../../components/ProfileAvatar.tsx";
import { taskStateChanged } from "../../state/commands.ts";
import { recipientRoles } from "../../state/profile-roles.ts";
import { type Outcome, OutcomeLine } from "./controls.tsx";
import "./profiles.css";

type Props = {
  client: LunaClient;
  sessionId: string | null;
  bridge: LunaBridge;
  onExtensions: () => void;
  onApply?: ((card: ProfileCard) => void) | undefined;
  current?: LeadProfile | undefined;
  active?: boolean;
};

const sources = { builtin: "Встроенный", user: "Личный", project: "Проектный" };
const actions = {
  read: "Чтение файлов",
  write: "Изменение файлов",
  shell: "Команды терминала",
  canvas: "Холст",
};
const capabilities = Object.keys(actions) as ProfileSpec["capabilities"];
const blank: ProfileSpec = {
  name: "",
  instructions: "",
  target: "inherit",
  capabilities: ["read"],
  components: [],
  plugins: [],
  delegates: [],
};

function keyOf({ scope, id }: ProfileRef) {
  return `${scope}:${id}`;
}

function componentKey({ kind, scope, name }: ComponentRef) {
  return `${kind}:${scope}:${name}`;
}

function toggle<T>(values: T[], value: T) {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

function modelLabel(target: ProfileSpec["target"]) {
  return target === "inherit" ? "По настройкам чата" : `${target.provider} · ${target.model}`;
}

const avatarNames = [
  "Синий",
  "Бирюзовый с кольцом",
  "Коралловый",
  "Фиолетовый с кольцом",
  "Зелёный",
  "Розовый",
  "Золотой",
];

function newAvatar(catalog: ProfileCatalog) {
  const used = new Set(
    catalog.cards.map(({ record }) => profileAvatarIndex(record.ref, record.spec.avatar)),
  );
  const free = avatarNames.findIndex((_, index) => !used.has(index));
  return free < 0 ? catalog.cards.length % avatarNames.length : free;
}

const purposes = new Map([
  ["main", "Универсальный помощник"],
  ["analyst", "Сравнение данных и проверка источников"],
  ["developer", "Изменения в коде и тесты"],
  ["reviewer", "Поиск ошибок и оценка рисков"],
]);

function purpose({ record: { spec, ref } }: ProfileCard) {
  const preset = ref.scope === "builtin" && purposes.get(ref.id);
  return (
    preset ||
    spec.instructions.trim().split("\n", 1)[0]?.slice(0, 120) ||
    spec.capabilities.map((c) => actions[c]).join(", ") ||
    "Без дополнительных инструкций"
  );
}

function McpNotice() {
  return (
    <p className="st-hint">
      Метки «только чтение» задаёт сам MCP-сервер. Они не гарантируют, что данные останутся без
      изменений.
    </p>
  );
}

function Problems({ card }: { card: ProfileCard }) {
  const problems = [...new Set([...card.blocked, ...card.missing])];
  if (!problems.length) return null;
  return (
    <div className="pf-warning">
      <strong>Профиль пока нельзя применить</strong>
      {problems.map((problem) => (
        <div key={problem}>{problem}</div>
      ))}
    </div>
  );
}

function Recipients({ card }: { card: ProfileCard }) {
  return (
    <div className="pf-review">
      <strong>Получатели материалов</strong>
      {card.recipients.length === 0 && (
        <span className="st-hint">Получатели пока не определены.</span>
      )}
      {card.recipients.map((r) => (
        <div key={JSON.stringify(r)}>
          <strong>{modelLabel(r)}</strong>
          <div>{r.address}</div>
          <div className="st-hint">{recipientRoles(r.role)}</div>
        </div>
      ))}
    </div>
  );
}

const mainAssignments =
  "Основной Луне в чате автоматически доступны все подходящие профили и временные роли.";
const assignmentLimits =
  "Нужны тот же сервер и та же модель, что у ведущего. Исполнитель получает только общие с ведущим права и меняет файлы в отдельной копии проекта. " +
  "Холст, терминал и инструменты MCP для изменения данных недоступны. Передавать поручение дальше нельзя.";

function withoutAssignments({ assignments: _, ...spec }: ProfileSpec): ProfileSpec {
  return spec;
}

function assignmentRefs(spec: ProfileSpec, self?: ProfileRef) {
  const refs = new Map<string, ProfileRef>();
  for (const ref of spec.assignments ?? []) {
    const key = keyOf(ref);
    if (key !== "builtin:main" && (!self || key !== keyOf(self))) refs.set(key, ref);
  }
  return refs;
}

// Выдача доступа из библиотеки может изменить только ссылки и ревизию.
// Если из другого окна изменили остальные поля, оставляем проверку конфликта серверу.
function syncPluginLinks(
  edit: ProfileEdit | undefined,
  before: ProfileCatalog | undefined,
  after: ProfileCatalog,
) {
  const previous = edit?.previous;
  if (!edit || !previous) return edit;
  const same = ({ record: { ref } }: ProfileCard) =>
    ref.id === previous.id && ref.scope === edit.scope;
  const initial = before?.cards.find(same)?.record;
  const current = after.cards.find(same)?.record;
  if (
    !initial ||
    !current ||
    initial.revision !== previous.revision ||
    current.revision === initial.revision
  )
    return edit;
  const { plugins: oldLinks, ...oldSpec } = initial.spec;
  const { plugins: links, ...spec } = current.spec;
  if (
    JSON.stringify(oldSpec) !== JSON.stringify(spec) ||
    JSON.stringify(oldLinks) === JSON.stringify(links)
  )
    return edit;
  const merged = edit.spec.plugins.filter((id) => !oldLinks.includes(id) || links.includes(id));
  for (const id of links) if (!oldLinks.includes(id) && !merged.includes(id)) merged.push(id);
  if (merged.length > 64) return edit;
  return {
    ...edit,
    previous: { ...previous, revision: current.revision },
    spec: { ...edit.spec, plugins: merged },
  };
}

type Library = ReturnType<typeof usePlugins>;
function packageLinks(library: Library, links: string[], ref?: ProfileRef) {
  const entries = new Map<string, { name: string; hint: string; granted: boolean }>();
  for (const card of library.page?.items ?? []) {
    if (!card.installed) continue;
    const granted = !!ref && card.profiles.some((p) => keyOf(p) === keyOf(ref));
    entries.set(`pkg:${card.id}`, { name: card.name, hint: pluginHint(card, granted), granted });
  }
  for (const link of links)
    if (!entries.has(link))
      entries.set(link, {
        name: link,
        granted: false,
        hint:
          library.page?.next !== undefined
            ? "Загрузите ещё плагины"
            : library.page
              ? "Не найден в библиотеке. Проверьте источник."
              : "Откройте библиотеку в задаче для проверки.",
      });
  return entries;
}

function pluginHint(card: PluginCard, granted: boolean) {
  return [
    sources[card.scope],
    card.version,
    ...card.parts.map((part) =>
      [part.kind === "skill" ? "Навык" : "MCP", part.name, part.issue].filter(Boolean).join(" "),
    ),
    ...card.issues,
    granted ? "Доступ выдан" : "Доступ не выдан",
  ].join(" · ");
}

// Ссылка на пакет не даёт доступа к его навыкам и MCP.
function Composition({ card, library }: { card: ProfileCard; library: Library }) {
  const { spec, ref } = card.record;
  const skills = spec.components.filter((c) => c.kind === "skill").map((c) => c.name);
  const servers = spec.components.filter((c) => c.kind === "mcp").map((c) => c.name);
  const plugins = new Map(spec.plugins.map((id) => [id, id.replace(/^pkg:/, "")]));
  for (const item of library.page?.items ?? []) {
    if (!item.installed) continue;
    const id = `pkg:${item.id}`;
    const granted = item.profiles.some((p) => keyOf(p) === keyOf(ref));
    if (granted || plugins.has(id)) plugins.set(id, item.name);
    if (!granted) continue;
    for (const part of item.parts) {
      if (part.kind === "skill") skills.push(part.name);
      if (part.kind === "mcp") servers.push(part.name);
    }
  }
  if (!skills.length && !servers.length && !plugins.size) return null;

  return (
    <span className="pf-specs">
      <SpecLine label="Навыки" names={skills} />
      <SpecLine label="MCP" names={servers} />
      <SpecLine label="Плагины" names={[...plugins.values()]} />
    </span>
  );
}

// Контуры book, plug и package из того же прототипа, что и портреты.
const specIcons = {
  Навыки: "M4 5c3-1 6-1 8 1 2-2 5-2 8-1v14q-4-2-8 0-4-2-8 0zM12 6v13",
  MCP: "m8 9 7 7m-4-10 7 7m-1-4 4-4m-8 0 3-3M9 10l-3 3a4 4 0 0 0 5 6l4-4m-8 2-5 5",
  Плагины: "M12 2 3 7v10l9 5 9-5V7L12 2ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5V14",
};

function SpecLine({ label, names }: { label: keyof typeof specIcons; names: string[] }) {
  return (
    <span className="pf-spec">
      <span>
        <svg
          aria-hidden="true"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={specIcons[label]} />
        </svg>
        {label}
      </span>
      <span>{names[0] ?? "Нет"}</span>
      {names.length > 1 && <span>+{names.length - 1}</span>}
    </span>
  );
}

function Summary({
  card,
  catalog,
  library,
}: {
  card: ProfileCard;
  catalog: ProfileCatalog;
  library: Library;
}) {
  const { spec, ref } = card.record;
  const main = keyOf(ref) === "builtin:main";
  const names = new Map(catalog.cards.map(({ record }) => [keyOf(record.ref), record.spec.name]));
  const assignments = [...assignmentRefs(spec, ref)].map(([key, target]) => {
    const name = names.get(key);
    return `${name ?? target.id} (${sources[target.scope]}${name ? "" : " · нет в каталоге"})`;
  });

  const rows = [
    ["Модель", modelLabel(spec.target)],
    ["Инструкции", spec.instructions || "Без дополнительных инструкций"],
    ["Инструменты", spec.capabilities.map((c) => actions[c]).join(", ")],
    ...(["skill", "mcp"] as const).map((kind) => [
      kind === "skill" ? "Навыки" : "Серверы MCP",
      spec.components
        .filter((c) => c.kind === kind)
        .map((c) => `${c.name} (${sources[c.scope]})`)
        .join(", "),
      kind,
    ]),
    [
      "Плагины",
      [...packageLinks(library, spec.plugins, ref)]
        .filter(([id, p]) => p.granted || spec.plugins.includes(id))
        .map(([, p]) => `${p.name} · ${p.hint}`)
        .join(", "),
    ],
    ["Поручения профилям", main ? mainAssignments : assignments.join(", "), "assignments"],
    ["Исполнители из subagents.toml", spec.delegates.join(", ")],
  ];
  return (
    <dl className="pf-summary">
      {rows.map(([label, value, kind]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            {value || "Нет"}
            {kind === "mcp" && value && <McpNotice />}
            {kind === "assignments" && value && <p className="st-hint">{assignmentLimits}</p>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Check({
  name,
  hint,
  checked,
  disabled,
  onChange,
}: {
  name: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
}) {
  return (
    <label className="pf-check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange} />
      <span>
        {name}
        {hint && <span className="st-hint">{hint}</span>}
      </span>
    </label>
  );
}

function AssignmentFields({
  draft,
  catalog,
  onChange,
}: {
  draft: ProfileEdit;
  catalog: ProfileCatalog;
  onChange: (refs: ProfileRef[]) => void;
}) {
  const self = draft.previous && { scope: draft.scope, id: draft.previous.id };
  const selected = assignmentRefs(draft.spec, self);
  const full = selected.size >= 64;
  const group = useRef<HTMLFieldSetElement>(null);
  const removedIndex = useRef<number | null>(null);
  useLayoutEffect(() => {
    const index = removedIndex.current;
    if (index === null || !group.current) return;
    removedIndex.current = null;
    const inputs = group.current.querySelectorAll<HTMLInputElement>("input");
    (inputs[index] ?? inputs[index - 1] ?? group.current).focus();
  });

  const cards = new Map(catalog.cards.map((card) => [keyOf(card.record.ref), card]));
  cards.delete("builtin:main");
  if (self) cards.delete(keyOf(self));
  const choices = [...selected].filter(([key]) => !cards.has(key));
  for (const [key, card] of cards) choices.push([key, card.record.ref]);

  return (
    <fieldset ref={group} tabIndex={-1} className="pf-group">
      <legend>Поручения профилям</legend>
      <p className="st-hint">
        Этот профиль может поручать работу только отмеченным профилям. {mainAssignments}
      </p>
      {full && (
        <p className="st-hint">Выбрано 64 из 64. Снимите отметку, чтобы выбрать другой профиль.</p>
      )}
      {!choices.length && <p className="st-hint">В каталоге пока нет других профилей.</p>}
      <div className="pf-grid pf-list pf-assignments">
        {choices.map(([key, ref], index) => {
          const card = cards.get(key);
          const checked = selected.has(key);
          const issue = card
            ? card.blocked.length || card.missing.length
              ? "Пока недоступен"
              : ""
            : "Нет в каталоге · снимите отметку, чтобы убрать";
          return (
            <Check
              key={key}
              name={card?.record.spec.name ?? ref.id}
              hint={[sources[ref.scope], issue].filter(Boolean).join(" · ")}
              checked={checked}
              disabled={!checked && full}
              onChange={() => {
                if (!card) removedIndex.current = index;
                const next = new Map(selected);
                if (checked) next.delete(key);
                else next.set(key, ref);
                onChange([...next.values()]);
              }}
            />
          );
        })}
      </div>
      <p className="st-hint">{assignmentLimits}</p>
    </fieldset>
  );
}

function Fields({
  library,
  draft,
  catalog,
  project,
  update,
  onExtensions,
}: {
  draft: ProfileEdit;
  catalog: ProfileCatalog;
  project: boolean;
  library: Library;
  update: (change: ProfileEdit) => void;
  onExtensions: () => void;
}) {
  const { spec } = draft;
  const { providers } = catalog;
  const avatar = profileAvatarIndex(
    draft.previous && { scope: draft.scope, id: draft.previous.id },
    spec.avatar,
  );
  const delegates = useMemo(() => new Set(catalog.delegates), [catalog.delegates]);
  const { target } = spec;
  const index =
    target === "inherit"
      ? -1
      : providers.findIndex((p) => p.provider === target.provider && p.model === target.model);
  const missingModel = target !== "inherit" && index < 0;
  const choices = useMemo(() => {
    const list = new Map(catalog.components.map((c) => [componentKey(c), c]));
    const selected = new Set<string>();
    for (const c of spec.components) {
      const key = componentKey(c);
      selected.add(key);
      if (!list.has(key)) list.set(key, { ...c, issue: "Нет в каталоге" });
    }
    return { list: [...list.values()], selected };
  }, [catalog.components, spec.components]);
  function change(patch: Partial<ProfileSpec>) {
    update({ ...draft, spec: { ...spec, ...patch } });
  }
  const id = useId();
  return (
    <>
      <div className="pf-grid">
        <label className="st-field">
          Название
          <input
            className="st-input"
            required
            aria-describedby={!spec.name.trim() ? `${id}-name` : undefined}
            maxLength={80}
            value={spec.name}
            onChange={(e) => change({ name: e.currentTarget.value })}
          />
        </label>
        <div className="st-field">
          <label htmlFor={id}>Область</label>
          <select
            id={id}
            className="st-input"
            value={draft.scope}
            disabled={!!draft.previous}
            onChange={(e) =>
              update({ ...draft, scope: e.currentTarget.value === "project" ? "project" : "user" })
            }
          >
            <option value="user">Личный · все проекты</option>
            <option value="project" disabled={!project}>
              Проектный · эта папка
            </option>
          </select>
        </div>
      </div>
      {!spec.name.trim() && (
        <p className="st-hint" id={`${id}-name`}>
          Введите название, чтобы проверить или сохранить профиль.
        </p>
      )}
      <fieldset className="pf-group">
        <legend>Портрет профиля</legend>
        <div className="pf-portraits">
          {avatarNames.map((name, index) => (
            <label key={name} title={name}>
              <input
                type="radio"
                name={`${id}-portrait`}
                aria-label={name}
                checked={index === avatar}
                onChange={() => change({ avatar: index })}
              />
              <ProfileAvatar avatar={index} size={44} />
              {index === avatar && <Icon name="check" size={16} />}
            </label>
          ))}
        </div>
      </fieldset>
      {draft.previous && <p className="st-hint">Чтобы изменить область, создайте копию профиля.</p>}
      {!project && (
        <p className="st-hint">Для проектного профиля откройте чат в доверенной папке.</p>
      )}
      <div className="st-field">
        <label htmlFor={`${id}-model`}>Модель</label>
        <select
          className="st-input"
          id={`${id}-model`}
          value={missingModel ? "missing" : index}
          onChange={(e) =>
            change({ target: providers[Number(e.currentTarget.value)] ?? "inherit" })
          }
        >
          <option value="-1">{modelLabel("inherit")}</option>
          {missingModel && (
            <option value="missing" disabled>
              {modelLabel(target)} · нет в настройках
            </option>
          )}
          {providers.map((p, i) => (
            <option key={JSON.stringify(p)} value={i}>
              {modelLabel(p)}
            </option>
          ))}
        </select>
        {missingModel && (
          <p className="pf-warning">Выберите модель из настроенных на этом компьютере.</p>
        )}
      </div>
      <label className="st-field">
        Инструкции
        <textarea
          className="st-input"
          rows={4}
          maxLength={8000}
          value={spec.instructions}
          onChange={(e) => change({ instructions: e.currentTarget.value })}
        />
      </label>
      <fieldset className="pf-group">
        <legend>Инструменты</legend>
        <p className="st-hint">Ограничения проекта и подтверждения действий сохраняются.</p>
        <div className="pf-grid">
          {capabilities.map((c) => (
            <Check
              key={c}
              name={actions[c]}
              checked={spec.capabilities.includes(c)}
              onChange={() => change({ capabilities: toggle(spec.capabilities, c) })}
            />
          ))}
        </div>
      </fieldset>
      {(["skill", "mcp"] as const).map((kind) => {
        const items = choices.list.filter((c) => c.kind === kind);
        const full = spec.components.filter((c) => c.kind === kind).length >= 64;
        return (
          <fieldset key={kind} className="pf-group">
            <legend>{kind === "skill" ? "Навыки" : "Серверы MCP"}</legend>
            {kind === "mcp" && items.length > 0 && <McpNotice />}
            {!items.length && (
              <p className="st-hint">
                В каталоге пока нет {kind === "skill" ? "навыков" : "серверов MCP"}.
              </p>
            )}
            {full && (
              <p className="st-hint">
                Выбрано 64 из 64. Снимите отметку, чтобы выбрать другой компонент.
              </p>
            )}
            <div className="pf-grid">
              {items.map(({ scope, name, issue }) => {
                const ref = { scope, kind, name };
                const key = componentKey(ref);
                const checked = choices.selected.has(key);
                return (
                  <Check
                    key={key}
                    name={name}
                    checked={checked}
                    hint={[sources[scope], issue].filter(Boolean).join(" · ")}
                    disabled={!checked && (!!issue || full)}
                    onChange={() =>
                      change({
                        components: checked
                          ? spec.components.filter((c) => componentKey(c) !== key)
                          : [...spec.components, ref],
                      })
                    }
                  />
                );
              })}
            </div>
          </fieldset>
        );
      })}
      <div>
        <button type="button" className="btn" onClick={onExtensions}>
          <Icon name="settings" size={16} />
          Настроить расширения
        </button>
      </div>
      <fieldset className="pf-group">
        <legend>Плагины</legend>
        <p className="st-hint">
          Отметка сохраняет ссылку. Чтобы выдать или отозвать доступ, откройте «Настроить
          расширения» → «Библиотека» и выберите сохранённый профиль.
        </p>
        {library.error && (
          <p className="st-hint">Библиотека недоступна. Проверьте связь с сервером.</p>
        )}
        {[
          ...packageLinks(
            library,
            spec.plugins,
            draft.previous ? { scope: draft.scope, id: draft.previous.id } : undefined,
          ),
        ].map(([id, p]) => (
          <Check
            key={id}
            name={p.name}
            checked={spec.plugins.includes(id)}
            hint={p.hint}
            disabled={!spec.plugins.includes(id) && spec.plugins.length >= 64}
            onChange={() => change({ plugins: toggle(spec.plugins, id) })}
          />
        ))}
        {library.page?.next !== undefined && (
          <button type="button" className="btn" disabled={library.loading} onClick={library.more}>
            Загрузить ещё плагины
          </button>
        )}
      </fieldset>
      <AssignmentFields
        draft={draft}
        catalog={catalog}
        onChange={(assignments) => change({ assignments })}
      />
      <fieldset className="pf-group">
        <legend>Исполнители из subagents.toml</legend>
        {!catalog.delegates.length && <p className="st-hint">Нет доступных исполнителей.</p>}
        {spec.delegates.length >= 64 && <p className="st-hint">Выбрано 64 из 64 исполнителей.</p>}
        <div className="pf-grid">
          {[...new Set([...catalog.delegates, ...spec.delegates])].map((name) => (
            <Check
              key={name}
              name={name}
              checked={spec.delegates.includes(name)}
              disabled={spec.delegates.length >= 64 && !spec.delegates.includes(name)}
              hint={delegates.has(name) ? "Субагент" : "Нет в каталоге"}
              onChange={() => change({ delegates: toggle(spec.delegates, name) })}
            />
          ))}
        </div>
      </fieldset>
    </>
  );
}

type Page = "catalog" | "export" | "remove";
type Operation = "save" | "remove" | "preview" | "export" | "import";
const progress = {
  save: "Сохраняю профиль…",
  remove: "Удаляю профиль…",
  preview: "Проверяю профиль…",
  export: "Сохраняю файл…",
  import: "Читаю файл…",
};
const errors = {
  save: "Не удалось сохранить профиль. Проверьте название и доступ к папке.",
  remove: "Не удалось удалить профиль. Обновите каталог и проверьте доступ к папке.",
  preview: "Не удалось проверить профиль. Проверьте настройки модели и повторите попытку.",
  export:
    "Не удалось записать файл. Проверьте доступ к папке, уберите секреты и локальные пути из профиля.",
  import:
    "Не удалось открыть профиль. Выберите файл Luna в формате JSON до 64 КиБ без секретов и локальных путей.",
};

export function Profiles(props: Props) {
  return <ProfilePanel key={props.sessionId ?? ""} {...props} />;
}

function ProfilePanel({
  client,
  sessionId,
  bridge,
  onExtensions,
  onApply,
  current,
  active = true,
}: Props) {
  const library = usePlugins(
    active && sessionId && typeof client.listPlugins === "function" ? client : null,
    sessionId,
  );
  const [catalog, setCatalog] = useState<ProfileCatalog>();
  const [selected, setSelected] = useState<string>();
  const [page, setPage] = useState<Page>("catalog");
  const [draft, setDraft] = useState<ProfileEdit>();
  const [preview, setPreview] = useState<ProfileCard>();
  const [includeModel, setIncludeModel] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [conflict, setConflict] = useState(false);
  const busy = outcome?.kind === "busy";
  const generation = useRef(0);
  const locked = useRef(false);
  const root = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const message = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const heading = useId();
  const inCatalog = !draft && page === "catalog";

  // Смена чата размонтирует панель. При возврате из библиотеки сохраняем черновик.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh запрашивает новую версию каталога.
  useEffect(() => {
    if (!active) return;
    let live = true;
    setLoading(true);
    setLoadFailed(false);
    setPreview(undefined);
    setPage("catalog");
    setOutcome((previous) => (previous?.kind === "ok" ? previous : null));
    client
      .profiles(sessionId)
      .then(
        (data) => {
          if (live) {
            setDraft((edit) => syncPluginLinks(edit, catalog, data));
            setCatalog(data);
          }
        },
        () => {
          if (live) setLoadFailed(true);
        },
      )
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
      generation.current++;
      locked.current = false;
    };
  }, [active, client, sessionId, refresh]);

  useLayoutEffect(() => {
    if (!active) return;
    if (!inCatalog) {
      (root.current?.querySelector<HTMLInputElement>("input[required]") ?? title.current)?.focus();
    } else if (opener.current && !loading) {
      const target = opener.current;
      opener.current = null;
      if (target.isConnected && !target.disabled) target.focus();
      else title.current?.focus();
    }
  }, [inCatalog, active, loading]);
  useEffect(() => {
    if (outcome?.kind === "error") message.current?.focus();
  }, [outcome]);

  useEffect(() => {
    if (preview) result.current?.focus();
  }, [preview]);

  const close = useCallback(() => {
    setDraft(undefined);
    setPreview(undefined);
    setPage("catalog");
    setConflict(false);
    setOutcome(null);
  }, []);
  useEffect(() => {
    if (!active || inCatalog) return;
    function onEscape(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (!locked.current) close();
    }
    document.addEventListener("keydown", onEscape, true);
    return () => document.removeEventListener("keydown", onEscape, true);
  }, [active, inCatalog, close]);

  async function run<T>(op: Operation, request: () => Promise<T>, done: (result: T) => void) {
    if (locked.current) return;
    locked.current = true;
    const ticket = generation.current;
    setOutcome({ kind: "busy", text: progress[op] });
    try {
      const result = await request();
      if (ticket !== generation.current) return;
      setOutcome(null);
      done(result);
    } catch (error) {
      if (ticket !== generation.current) return;
      const stale = error instanceof ServerError && error.code === "profile_conflict";
      const resetAssignments =
        op === "save" && stale && !conflict && draft?.previous && draft.spec.assignments?.length;
      if (op === "save" && stale) setConflict(true);
      if (resetAssignments && draft) {
        setDraft({ ...draft, spec: withoutAssignments(draft.spec) });
        setPreview(undefined);
      }
      setOutcome({
        kind: "error",
        text:
          stale && op === "save"
            ? "Профиль изменился или имя уже занято. Задайте другое имя и сохраните копию." +
              (resetAssignments ? " Для копии заново отметьте профили для поручений." : "")
            : stale && op === "remove"
              ? "Профиль изменился или был удалён. Обновите каталог и проверьте его заново."
              : errors[op],
      });
    } finally {
      if (ticket === generation.current) locked.current = false;
    }
  }

  function saved(ref: ProfileRef | undefined, text: string) {
    if (sessionId) taskStateChanged(sessionId);
    close();
    setSelected(ref ? keyOf(ref) : undefined);
    setOutcome({ kind: "ok", text });
    setLoading(true);
    setRefresh((n) => n + 1);
  }

  function begin(button: HTMLButtonElement, edit?: ProfileEdit, next: Page = "catalog") {
    opener.current = button;
    if (card) setSelected(keyOf(card.record.ref));
    setOutcome(null);
    if (edit && !edit.previous && edit.spec.avatar === undefined && catalog) {
      setDraft({ ...edit, spec: { ...edit.spec, avatar: newAvatar(catalog) } });
    } else if (edit?.previous && edit.spec.assignments) {
      const self = { scope: edit.scope, id: edit.previous.id };
      const assignments = [...assignmentRefs(edit.spec, self).values()];
      setDraft({ ...edit, spec: { ...edit.spec, assignments } });
    } else setDraft(edit);
    setPage(next);
    setIncludeModel(false);
  }

  const currentKey = current ? keyOf(current.ref) : "builtin:main";
  const card =
    catalog?.cards.find((c) => keyOf(c.record.ref) === (selected ?? currentKey)) ??
    catalog?.cards[0];
  const record = card?.record;
  const personal = record && record.ref.scope !== "builtin";
  const exportValue =
    page === "export" &&
    record &&
    PortableProfile.parse({
      format: "luna-profile",
      version: 1,
      spec: { ...record.spec, target: includeModel ? record.spec.target : "inherit" },
    });
  const valid = !!draft?.spec.name.trim() && (draft.scope !== "project" || !!sessionId);
  const headingText = draft
    ? draft.previous
      ? "Изменить профиль"
      : "Новый профиль"
    : page === "remove"
      ? "Удалить профиль?"
      : page === "export"
        ? "Экспорт профиля"
        : "Профили агентов";

  return (
    <section ref={root} className="st-panel pf-panel" hidden={!active} aria-labelledby={heading}>
      <h2 ref={title} tabIndex={-1} className="st-title" id={heading}>
        {headingText}
      </h2>
      {loading && <p role="status">Загружаю профили…</p>}
      {loadFailed && (
        <div>
          <p role="alert">Не удалось обновить каталог. Проверьте, работает ли сервер Luna.</p>
          <button className="btn" type="button" onClick={() => setRefresh((n) => n + 1)}>
            Повторить
          </button>
        </div>
      )}
      <div ref={message} tabIndex={-1}>
        <OutcomeLine outcome={outcome} />
        {page === "remove" && outcome?.kind === "error" && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              close();
              setRefresh((n) => n + 1);
            }}
          >
            Обновить каталог
          </button>
        )}
      </div>
      {catalog && (
        <fieldset className="pf-body" disabled={busy || loading || loadFailed}>
          <div hidden={!inCatalog}>
            <div className="st-actions">
              <button
                className={onApply ? "btn" : "btn btn--primary"}
                type="button"
                onClick={(e) => begin(e.currentTarget, { scope: "user", spec: blank })}
              >
                <Icon name="plus" size={16} />
                Создать профиль
              </button>
              {bridge.importProfileFile && (
                <button
                  className="btn"
                  type="button"
                  onClick={(e) => {
                    const button = e.currentTarget;
                    const read = bridge.importProfileFile;
                    if (read)
                      void run(
                        "import",
                        () => read(),
                        (file) => {
                          if (file) begin(button, { scope: "user", spec: file.spec });
                        },
                      );
                  }}
                >
                  Импортировать
                </button>
              )}
            </div>
            {current && current.status !== "ready" && (
              <p className="pf-warning">
                Профиль чата «{current.name}»{" "}
                {{ changed: "изменён", removed: "удалён", blocked: "недоступен" }[current.status]}.
                {current.status === "blocked"
                  ? "Проверьте подключения и выберите профиль заново."
                  : "В чате остаётся прежняя версия."}
              </p>
            )}
            <div className="pf-cards">
              {inCatalog &&
                catalog.cards.map((item) => {
                  const { ref, spec } = item.record;
                  const key = keyOf(ref);
                  const chosen =
                    key === currentKey && sessionId && (!current || current.status === "ready");
                  return (
                    <button
                      type="button"
                      key={key}
                      className="pf-card"
                      aria-pressed={item === card}
                      onClick={() => {
                        setSelected(key);
                        setOutcome(null);
                      }}
                    >
                      <span className="pf-card-head">
                        <span className="pf-orbit">
                          <ProfileAvatar profile={ref} avatar={spec.avatar} size={58} />
                        </span>
                        <span className="pf-identity">
                          <strong title={spec.name}>{spec.name}</strong>
                          <span className="pf-source">
                            {sources[ref.scope]}
                            {chosen && <span>В чате</span>}
                          </span>
                        </span>
                        {item === card && <Icon name="check" size={18} />}
                      </span>
                      <span className="pf-purpose">{purpose(item)}</span>
                      <Composition card={item} library={library} />
                      {!!(item.blocked.length || item.missing.length) && (
                        <span className="pf-problem">
                          <Icon name="alert" size={16} /> Требует настройки
                        </span>
                      )}
                    </button>
                  );
                })}
            </div>
            {!card && (
              <p className="st-hint">Пока нет профилей. Создайте свой или откройте файл.</p>
            )}
            {card && record && (
              <>
                {inCatalog && <Problems card={card} />}
                <div className="st-actions pf-secondary">
                  {inCatalog && (
                    <details key={keyOf(record.ref)} className="pf-details">
                      <summary>Подробнее</summary>
                      <Recipients card={card} />
                      <Summary card={card} catalog={catalog} library={library} />
                    </details>
                  )}
                  {bridge.exportProfileFile && (
                    <button
                      type="button"
                      className="btn"
                      onClick={(e) => begin(e.currentTarget, undefined, "export")}
                    >
                      <Icon name="download" size={16} />
                      Экспортировать
                    </button>
                  )}
                  {personal && (
                    <button
                      type="button"
                      className="btn btn--danger"
                      onClick={(e) => begin(e.currentTarget, undefined, "remove")}
                    >
                      <Icon name="trash" size={16} />
                      Удалить
                    </button>
                  )}
                  {!!(
                    card.missing.length ||
                    card.blocked.length ||
                    library.page?.items.some((item) =>
                      item.profiles.some((p) => keyOf(p) === keyOf(record.ref)),
                    )
                  ) && (
                    <button className="btn btn--ghost" type="button" onClick={onExtensions}>
                      Настроить расширения
                    </button>
                  )}
                </div>
                <fieldset
                  className="st-actions pf-actions"
                  aria-label={`Действия с профилем «${record.spec.name}»`}
                >
                  {inCatalog && (
                    <div className="pf-selected">
                      <ProfileAvatar profile={record.ref} avatar={record.spec.avatar} />
                      <h3 title={record.spec.name}>{record.spec.name}</h3>
                    </div>
                  )}
                  {sessionId && onApply && (
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={
                        !!(card.blocked.length || card.missing.length) ||
                        (current?.status === "ready" &&
                          current.reviewId === card.reviewId &&
                          currentKey === keyOf(record.ref))
                      }
                      onClick={() => onApply(card)}
                    >
                      Применить к чату
                    </button>
                  )}
                  {personal && (
                    <button
                      type="button"
                      className="btn"
                      onClick={(e) => {
                        if (record.ref.scope !== "builtin")
                          begin(e.currentTarget, {
                            scope: record.ref.scope,
                            spec: record.spec,
                            previous: { id: record.ref.id, revision: record.revision },
                          });
                      }}
                    >
                      <Icon name="edit" size={16} />
                      Изменить
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    onClick={(e) =>
                      begin(e.currentTarget, {
                        scope: "user",
                        spec: {
                          ...withoutAssignments(record.spec),
                          avatar: profileAvatarIndex(record.ref, record.spec.avatar),
                          name: `${record.spec.name.slice(0, 72)} · копия`,
                        },
                      })
                    }
                  >
                    <Icon name="copy" size={16} />
                    Создать копию
                  </button>
                </fieldset>
              </>
            )}
          </div>
          {draft && (
            <div>
              <div className="st-fields">
                <Fields
                  library={library}
                  draft={draft}
                  catalog={catalog}
                  project={!!sessionId}
                  update={(edit) => {
                    setDraft(edit);
                    setPreview(undefined);
                    setOutcome(null);
                  }}
                  onExtensions={onExtensions}
                />
                <p className="st-hint">
                  Проверка не запускает модель и серверы MCP. Сохранение меняет только шаблон.
                </p>
                {preview && (
                  <div role="status" ref={result} tabIndex={-1}>
                    <Problems card={preview} />
                    {!preview.blocked.length && !preview.missing.length && (
                      <strong>Профиль готов к работе</strong>
                    )}
                    <details className="pf-details">
                      <summary>Подробнее</summary>
                      <Recipients card={preview} />
                    </details>
                  </div>
                )}
              </div>
              <fieldset className="st-actions pf-actions" aria-label="Действия с черновиком">
                <button
                  className="btn btn--primary"
                  type="button"
                  disabled={!valid}
                  onClick={() => {
                    const edit = conflict ? { scope: draft.scope, spec: draft.spec } : draft;
                    void run(
                      "save",
                      () => client.saveProfile(sessionId, edit),
                      (result) => saved(result.ref, "Профиль сохранён"),
                    );
                  }}
                >
                  {conflict ? "Сохранить копию" : "Сохранить"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!valid}
                  onClick={() =>
                    run(
                      "preview",
                      () =>
                        client.previewProfile(
                          sessionId,
                          draft.spec,
                          draft.previous && !conflict
                            ? { scope: draft.scope, ...draft.previous }
                            : undefined,
                        ),
                      setPreview,
                    )
                  }
                >
                  Проверить профиль
                </button>
                <button type="button" className="btn btn--ghost" onClick={close}>
                  Отмена
                </button>
              </fieldset>
            </div>
          )}
          {page === "remove" && personal && (
            <>
              <p>
                Удалить «{record.spec.name}» из каталога? Чаты, файлы, навыки и серверы останутся.
              </p>
              <div className="st-actions">
                <button type="button" className="btn" onClick={close}>
                  Отмена
                </button>
                <button
                  type="button"
                  disabled={outcome?.kind === "error"}
                  className="btn btn--danger-solid"
                  onClick={() =>
                    run(
                      "remove",
                      () => client.removeProfile(sessionId, record.ref, record.revision),
                      () => saved(undefined, "Профиль удалён"),
                    )
                  }
                >
                  Удалить профиль
                </button>
              </div>
            </>
          )}
          {page === "export" && exportValue && record && (
            <>
              <p>Проверьте содержимое файла. Уберите из инструкций личные данные и секреты.</p>
              {record.spec.target !== "inherit" && (
                <Check
                  name="Включить модель профиля"
                  hint={includeModel ? modelLabel(record.spec.target) : modelLabel("inherit")}
                  checked={includeModel}
                  onChange={() => setIncludeModel(!includeModel)}
                />
              )}
              <pre>{JSON.stringify(exportValue, null, 2)}</pre>
              <fieldset className="st-actions pf-actions" aria-label="Экспорт профиля">
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    const write = bridge.exportProfileFile;
                    if (write)
                      void run(
                        "export",
                        () => write(exportValue),
                        (result) => {
                          if (result === "saved") {
                            close();
                            setOutcome({ kind: "ok", text: "Файл сохранён" });
                          }
                        },
                      );
                  }}
                >
                  Сохранить JSON
                </button>
                <button type="button" className="btn btn--ghost" onClick={close}>
                  Отмена
                </button>
              </fieldset>
            </>
          )}
        </fieldset>
      )}
    </section>
  );
}
