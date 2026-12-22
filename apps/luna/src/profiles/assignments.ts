/** Поручения ведущего. Не создают провайдер, подключение MCP или новый журнал. */
import {
  defineTool,
  fail,
  ok,
  type SubagentRunner,
  type SubagentSpec,
  type Tool,
} from "@luna/core";
import type { AgentRun, ProfileCard, ProfileCatalog, ProfileRef } from "@luna/protocol";
import { AssignmentParams as params } from "@luna/protocol";
import { assignmentChanges } from "./assignment-changes.ts";
import { componentKey, isMain } from "./inventory.ts";
import { type ProfileContext, pluginRefs, profileCatalog, resolveProfile } from "./resolve.ts";
import { ProfileStore } from "./store.ts";

type Entry = NonNullable<ProfileCatalog["assignable"]>[number];
type Assignment = NonNullable<AgentRun["assignment"]>;
const keyOf = (ref: ProfileRef) => `${ref.scope}-${ref.id}`;
const canRead = "Чтение";
const canWrite = "Запись в копии";
const recipient = (lead: ProfileCard) =>
  lead.recipients.find((r) => r.role.split(", ").includes("main"));

export function assignable(
  lead: ProfileCard,
  catalog: ProfileCatalog,
  ctx: ProfileContext,
): Entry[] {
  const main = isMain(lead.record);
  const allowed = new Set(lead.record.spec.assignments?.map(keyOf));
  const components = new Set(lead.available.map(componentKey));
  const route = recipient(lead);
  const result: Entry[] = [];
  for (const card of catalog.cards) {
    const { ref, spec } = card.record;
    const key = keyOf(ref);
    if (isMain(card.record) || key === keyOf(lead.record.ref) || (!main && !allowed.has(key)))
      continue;
    const rights: string[] = [];
    const caps = lead.record.spec.capabilities;
    if (caps.includes("read") && spec.capabilities.includes("read")) rights.push(canRead);
    if (
      caps.includes("write") &&
      spec.capabilities.includes("write") &&
      ctx.config.subagentsAllowWrite
    )
      rights.push(canWrite);
    const issue =
      !route || lead.blocked.length || lead.missing.length
        ? "Проверьте ведущий профиль"
        : spec.target !== "inherit" &&
            (spec.target.provider !== route.provider || spec.target.model !== route.model)
          ? "Другой сервер или модель"
          : (card.blocked[0] ??
            card.missing[0] ??
            (spec.components.some((c) => !components.has(componentKey(c))) ||
            pluginRefs(card).some((id) => !pluginRefs(lead).includes(id))
              ? "Расширение недоступно ведущему"
              : card.recipients.some((r) => r.role.startsWith("mcp:"))
                ? "Для вызовов MCP плагина выберите профиль ведущим."
                : undefined));
    result.push({ key, ref, name: spec.name, rights, ...(issue ? { issue } : {}) });
  }
  return result;
}

export interface AssignmentHost {
  context: () => ProfileContext;
  /** Снимок карточки ведущего хранится в диалоге, включая удалённые шаблоны. */
  lead: ProfileCard | undefined;
  runner: SubagentRunner;
  pluginSkill?: (id: string, name: string, signal: AbortSignal) => Promise<string>;
  skillAvailable: (name: string, scope: string) => boolean;
  methods: (name: string, revision: string) => Tool[];
}
export function assignments(host: AssignmentHost) {
  const changes = assignmentChanges();
  const current = (key?: string) => {
    const ctx = host.context();
    const store = new ProfileStore(ctx.env);
    const records = store.list(ctx.root);
    const catalog = profileCatalog(
      key && key !== "catalog" ? records.filter((r) => isMain(r) || keyOf(r.ref) === key) : records,
      ctx,
    );
    const lead = host.lead ?? catalog.cards.find((c) => isMain(c.record));
    if (!lead) throw Error("profile_invalid");
    const entries = assignable(lead, catalog, ctx);
    return { ctx, catalog, lead, entries };
  };
  // Пересчитываем разрешения по запросу. Полный каталог в каждый запрос к модели не включаем.
  let selected: { key: string; revision: string } | undefined;
  const prepare = (line: string, legacy: ReadonlySet<string>) => {
    selected = undefined;
    if (!line.startsWith("@")) return line;
    const tagged = /^@\[([^\]\r\n]{1,160})\]\(luna-agent:([a-zA-Z0-9_-]+)\)\s+([\s\S]+)$/.exec(
      line,
    );
    const typed = /^@([\p{L}\d_-]+)\s+([\s\S]+)$/u.exec(line);
    if (!tagged && (!typed || legacy.has(typed[1] ?? ""))) {
      if (/^@\[[^\n]*\]\(luna-agent:/.test(line)) throw Error("profile_blocked");
      return line;
    }
    const { entries, catalog } = current(tagged?.[2]);
    const matches = entries.filter((e) =>
      tagged ? e.key === tagged[2] : e.name.toLowerCase() === typed?.[1]?.toLowerCase(),
    );
    if (!matches.length && !tagged) return line;
    const entry = matches[0];
    const card = catalog.cards.find((c) => keyOf(c.record.ref) === entry?.key);
    if (
      matches.length !== 1 ||
      !entry ||
      entry.issue ||
      !card ||
      (tagged && tagged[1] !== entry.name.replaceAll("]", "）") && tagged[1] !== entry.name)
    )
      throw Error("profile_blocked");
    selected = { key: entry.key, revision: card.reviewId };
    return `Поручи задачу специалисту «${entry.name}» через delegate (key=${entry.key}). Проверь результат и ответь мне.\n${tagged?.[3] ?? typed?.[2]}`;
  };
  const tool = defineTool({
    name: "delegate",
    description:
      "Delegate a specific subtask to a specialist on your own model. For simple requests answer directly. Keys: builtin-analyst, builtin-reviewer, builtin-developer (writes only if allowed). Call with key=catalog to list allowed profiles first. For a new temporary read-only role use key=temporary with name and instructions. For every job provide goal, done (acceptance criterion), materials (short text excerpts or project paths, never secrets). Only this brief reaches the specialist. Use their answer, handle feedback, check conflicting edits and summarize results yourself.",
    params,
    async run(args, ctx) {
      const parent = ctx.agent;
      if (!parent || !ctx.session) return fail("Нет активного чата");
      try {
        const { lead, catalog, entries, ctx: context } = current(args.key);
        const route = recipient(lead);
        if (!route || lead.blocked.length || lead.missing.length)
          return fail("Проверьте профиль ведущего");
        const temporary = isMain(lead.record) && context.config.subagentsDynamic;
        if (args.key === "catalog")
          return ok(
            JSON.stringify({
              temporary,
              profiles: entries.map(({ key, name, rights, issue }) => ({
                key,
                name,
                rights,
                issue,
              })),
            }),
          );
        const { goal, done, key } = args;
        if (!goal || !done) return fail("Укажите цель goal и критерий готовности done.");
        if (selected && selected.key !== key)
          return fail("Пользователь выбрал другого исполнителя.");
        let name: string;
        let prompt: string;
        let rights: string[];
        const tools: string[] = [];
        const skills: string[] = [];
        const entry = entries.find((e) => e.key === key);
        const chosen = catalog.cards.find((c) => keyOf(c.record.ref) === key);
        const record = chosen?.record;
        if (key === "temporary") {
          if (!temporary || !args.name || !args.instructions)
            return fail("Временная роль недоступна или пропущены name и instructions.");
          name = args.name;
          prompt = args.instructions;
          rights = [canRead];
        } else {
          if (
            !entry ||
            entry.issue ||
            !record ||
            args.name ||
            args.instructions ||
            (selected && selected.revision !== chosen?.reviewId)
          )
            return fail(entry?.issue ?? "Профиль недоступен. Проверьте список через key=catalog.");
          name = entry.name;
          prompt = record.spec.instructions;
          rights = [...entry.rights];
          const resolved =
            record.spec.components.length || (chosen && pluginRefs(chosen).length)
              ? resolveProfile(record, context)
              : null;
          if (resolved && resolved.card.reviewId !== chosen?.reviewId)
            return fail("Права профиля изменились.");
          for (const { item, part } of resolved?.plugins?.parts ?? []) {
            // Обязательное разовое подтверждение T4 несовместимо с read-only MCP поручения D7.1.
            if (part.kind !== "skill" || !host.pluginSkill)
              return fail("Откройте профиль как ведущий для вызовов MCP плагина.");
            const body = await host.pluginSkill(item.card.id, part.name, ctx.signal);
            prompt += `\n\nНавык ${part.name}\n${body}`;
            rights.push(`Навык · ${part.name}`);
          }
          for (const ref of record.spec.components) {
            if (ref.kind === "skill") {
              if (!host.skillAvailable(ref.name, ref.scope))
                return fail("Навык недоступен. Проверьте профиль.");
              skills.push(ref.name);
              rights.push(`Навык · ${ref.name}`);
            } else {
              const revision = resolved?.sources?.mcp.get(ref.name);
              const methods =
                revision && rights.includes(canRead) ? host.methods(ref.name, revision) : [];
              if (!methods.length)
                return fail("Нет доступных методов чтения MCP. Проверьте профиль.");
              tools.push(...methods.map((t) => t.name));
              rights.push(`MCP · ${ref.name}`);
            }
          }
        }
        if (rights.includes(canRead)) tools.push("ls", "read_file", "glob", "grep");
        if (rights.includes(canWrite)) tools.push("write_file", "edit_file", "delete");
        const materials = args.materials ?? [];
        const assignment: Assignment = {
          key,
          name,
          goal,
          done,
          rights,
          materials,
          provider: route.provider,
          model: route.model,
          address: route.address,
          ...(key === "temporary" ? { temporary: prompt } : {}),
        };
        const spec: SubagentSpec = {
          name: `luna-d7-${key}`,
          description: name,
          prompt,
          tools,
          skills,
          model: null,
          maxSteps: context.config.subagentsMaxSteps,
          maxCost: null,
          context: "",
          auto: false,
          unsafe: false,
          disabled: false,
          version: 1,
          isolation: "auto",
        };
        const brief = [
          goal,
          `Критерий готовности: ${done}`,
          ...materials.map((m) => `Материал: ${m}`),
        ].join("\n");
        const approved = chosen?.reviewId;
        const validateAssignment = () => {
          try {
            const next = current(key);
            if (next.lead.reviewId !== lead.reviewId) return false;
            if (key === "temporary") return next.ctx.config.subagentsDynamic;
            return (
              next.entries.some(
                (e) => e.key === key && !e.issue && e.rights.join() === entry?.rights.join(),
              ) &&
              next.ctx.config.subagentsMaxSteps === context.config.subagentsMaxSteps &&
              next.catalog.cards.some((c) => keyOf(c.record.ref) === key && c.reviewId === approved)
            );
          } catch {
            return false;
          }
        };
        const result = await host.runner.run(parent, ctx.session, spec, brief, {
          assignment,
          validateAssignment,
          signal: ctx.signal,
          callId: ctx.callId,
          emit: ctx.emit,
          ...(ctx.turnId ? { turnId: ctx.turnId } : {}),
          ...(ctx.runId ? { runId: ctx.runId } : {}),
        });
        const proposal = await changes.propose(
          result,
          name,
          ctx.session.id,
          context,
          validateAssignment,
        );
        const answer = result.ok ? result.text : `Поручение не выполнено: ${result.error}`;
        return {
          content: [{ type: "text", text: answer + proposal }],
          isError: !result.ok,
          detail: name,
        };
      } catch {
        return fail("Поручение недоступно. Проверьте профиль, модель и подключения.");
      }
    },
  });
  return { tool, apply: changes.tool, prepare, addressed: () => selected !== undefined };
}
