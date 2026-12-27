import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute } from "node:path";
import {
  canonicalPath,
  ProjectIndex,
  type SessionInfo,
  toAbsPath,
  userConfigDir,
  userStateDir,
} from "@luna/core";
import type { ChannelControl, ChannelStatus } from "@luna/protocol";
import { readBinding } from "../profiles/binding.ts";
import type { ServerState } from "../server/app.ts";
import {
  ensurePersonal,
  homeOrRoot,
  personalDirWithSource,
  personalKey,
} from "../server/personal.ts";
import { taskTree } from "../server/review.ts";
import { isChatSession } from "../server/runtime.ts";
import { sessionThread } from "../server/session-threads.ts";
import { dbPath } from "../store.ts";
import { type ChatScope, dialoguePage } from "./agent.ts";
import { shortTitle } from "./menu.ts";

export type Grant = {
  path: string;
  access: "read" | "edit";
  version: string;
  chatVersion?: string;
  session?: string;
  number?: number;
};
/** Кнопки истории действуют только для этого владельца, чата и набора прав. */
export function historyKey(binding: string, grant: Grant) {
  return createHash("sha256")
    .update(JSON.stringify([binding, grant.version, grant.chatVersion, grant.session]))
    .digest("hex")
    .slice(0, 32);
}
type Mode = NonNullable<ChannelStatus["projectMode"]>;
type TelegramMeta = { binding?: string; project?: string | null; version?: string };
type Revoked = { path: string; version: string; chatVersion?: string; sharedOnly?: boolean };
const personalGrant = (path: string, mode: Mode): Grant => ({
  path,
  access: "read",
  version: randomUUID(),
  ...(mode === "all" && { chatVersion: randomUUID() }),
});
const rootOf = (info: SessionInfo) => taskTree(info)?.projectRoot ?? info.workdir;
interface Routes {
  projectMode: Mode;
  control: ChannelControl;
  controlChangedAt?: number;
  lastNumber?: number;
  personal: Grant;
  projects: Grant[];
  selected: string | null;
}
export const label = (project: string | null) =>
  project ? shortTitle(basename(project), "Проект") : "Без проекта";

export class ChannelRoutes {
  constructor(
    private state: ServerState,
    private readonly onMove?: (binding: string, revoked: Grant[]) => void,
  ) {}
  private valid(path: string) {
    try {
      return (
        isAbsolute(path) &&
        !homeOrRoot(toAbsPath(path), this.state.env) &&
        lstatSync(path).isDirectory() &&
        canonicalPath(path) === path &&
        this.state.trustCheck?.(path) === true
      );
    } catch {
      return false;
    }
  }
  private read(binding: string): Routes | null {
    const data = this.state.log.channels().config(binding);
    if (!data) return null;
    const routes: Routes = JSON.parse(data);
    // У старых клиентов пустой список неотличим от явного отзыва всех папок.
    // Расширять права существующих подключений без выбора владельца нельзя.
    routes.projectMode ??= "selected";
    // В D9.2 автоматический limited для привязанного владельца не был его выбором.
    // Явные ограничения, неизвестные записи и старые выборочные привязки сохраняются.
    if (
      routes.control === "limited" &&
      routes.projectMode === "all" &&
      routes.controlChangedAt === undefined
    )
      routes.control = "session";
    else if (routes.control !== "ask" && routes.control !== "full" && routes.control !== "session")
      routes.control = "limited";
    if (routes.lastNumber === undefined) {
      routes.lastNumber = routes.projects.length;
      routes.projects.forEach((p, i) => {
        p.number = i + 1;
      });
    }
    const personal = personalKey(this.state.env);
    if (routes.personal.path !== personal) {
      // Папка, ставшая личной, больше не может оставаться обычным проектом:
      // иначе в selected сохранились бы и чаты компьютера, и доступ к файлам.
      const revoked = [routes.personal, ...routes.projects.filter((p) => p.path === personal)];
      routes.projects = routes.projects.filter((p) => p.path !== personal);
      if (routes.selected === personal) routes.selected = null;
      routes.personal = personalGrant(personal, routes.projectMode);
      this.saveGrants(binding, routes, revoked);
      this.onMove?.(binding, revoked);
    }
    return routes;
  }
  private save(binding: string, routes: Routes) {
    this.state.log.channels().save(binding, JSON.stringify(routes));
  }
  private saveGrants(
    binding: string,
    routes: Routes,
    removed: readonly Revoked[],
    rotations?: ReadonlyMap<string, string>,
  ) {
    const store = this.state.log.channels();
    this.state.log.transaction(() => {
      this.save(binding, routes);
      for (const { path, version, chatVersion } of removed) {
        // При смене read/edit перенос диалогов сам отзывает прежнюю версию проекта.
        const next = rotations?.get(version);
        if (next)
          store.rotateProjectChats(binding, path, version, next, path === routes.personal.path);
        else store.invalidate(binding, version);
        if (chatVersion) store.invalidate(binding, chatVersion);
      }
    });
  }
  refreshPersonal(binding: string) {
    this.read(binding);
  }
  mode(binding: string) {
    return this.read(binding)?.projectMode ?? "selected";
  }
  control(binding: string): ChannelControl {
    return this.read(binding)?.control ?? "limited";
  }
  acceptsDate(binding: string, at: number, callback = false) {
    const changed = this.read(binding)?.controlChangedAt;
    if (changed === undefined) return true;
    // У callback есть точное время получения. Дата сообщения Telegram округлена
    // до секунды, поэтому вся секунда смены прав неоднозначна.
    return callback ? at >= changed : Math.floor(at / 1000) > Math.floor(changed / 1000);
  }
  /** Выбор владельца меняет версии прав, но не состав и доступность проектов. */
  setControl(binding: string, control: ChannelControl): Grant[] {
    const routes = this.read(binding);
    if (!routes) throw Error("Unpaired");
    if (routes.control === control) return [];
    const personal = routes.personal;
    const removed = [personal, ...routes.projects];
    const rotations = new Map<string, string>();
    const renew = (grant: Grant): Grant => {
      const version = randomUUID();
      rotations.set(grant.version, version);
      return { ...grant, version, ...(grant.chatVersion && { chatVersion: randomUUID() }) };
    };
    routes.control = control;
    routes.personal = renew(routes.personal);
    routes.projects = routes.projects.map(renew);
    const { log } = this.state;
    log.transaction(() => {
      routes.controlChangedAt = Math.max(routes.controlChangedAt ?? 0, Date.now());
      this.saveGrants(binding, routes, removed, rotations);
      log.channels().suspend(binding);
    });
    return removed;
  }
  init(binding: string, projectMode: Mode = "all") {
    if (this.read(binding)) return;
    const index = new ProjectIndex(dbPath(this.state.env));
    try {
      const { dir, source } = personalDirWithSource(this.state.env);
      const key = toAbsPath(dir);
      if (source !== "default" && !index.isTrusted(key)) throw Error("Untrusted personal folder");
      const { workdir, changed } = ensurePersonal(this.state.env, index, key);
      this.save(binding, {
        projectMode,
        control: "session",
        lastNumber: 0,
        personal: personalGrant(workdir, projectMode),
        projects: [],
        selected: null,
      });
      if (changed) this.state.status.publish({ event: "projects_changed" });
    } finally {
      index.close();
    }
  }
  grants(binding: string) {
    const r = this.read(binding);
    return r ? [r.personal, ...r.projects] : [];
  }
  removeProject(binding: string, path: string) {
    const routes = this.read(binding);
    if (!routes) return;
    if (routes.personal.path === path) {
      // Recreating the personal folder starts a new read-only chat. Never recover
      // the old session, pending approvals or scheduled deliveries.
      const previous = routes.personal;
      routes.personal = personalGrant(path, routes.projectMode);
      this.saveGrants(binding, routes, [previous]);
      return previous;
    }
    const grant = routes.projects.find((p) => p.path === path);
    if (!grant) return;
    routes.projects = routes.projects.filter((p) => p !== grant);
    if (routes.selected === path) routes.selected = null;
    this.saveGrants(binding, routes, [grant]);
    return grant;
  }
  private excluded(routes: Routes) {
    const { env } = this.state;
    return new Set<string>(
      [
        homedir(),
        env.HOME,
        env.USERPROFILE,
        userConfigDir(env),
        userStateDir(env),
        routes.personal.path,
      ]
        .filter((x): x is string => !!x && isAbsolute(x))
        .map(toAbsPath),
    );
  }
  /** Тот же индекс, что у Desktop. Читаем при открытии списка, без фонового опроса. */
  private indexed(routes: Routes) {
    const blocked = this.excluded(routes);
    const index = new ProjectIndex(dbPath(this.state.env), { readonly: true });
    try {
      return index
        .list()
        .flatMap(({ trusted, path }) =>
          trusted && dirname(path) !== path && !blocked.has(path) ? [path] : [],
        );
    } finally {
      index.close();
    }
  }
  private discover(binding: string, routes: Routes) {
    if (routes.projectMode !== "all") return routes.projects;
    const byPath = new Map(routes.projects.map((p) => [p.path, p]));
    const visible: Grant[] = [];
    let changed = false;
    for (const path of this.indexed(routes)) {
      let grant = byPath.get(path);
      if (!grant) {
        if (!this.valid(path)) continue;
        grant = { path, access: "edit", version: randomUUID(), chatVersion: randomUUID() };
        routes.projects.push(grant);
        changed = true;
      }
      visible.push(grant);
    }
    if (changed) this.save(binding, routes);
    return visible;
  }
  private chatsAllowed(grant: Grant, allow: boolean, removed: Revoked[]) {
    if (allow) grant.chatVersion ??= randomUUID();
    else if (grant.chatVersion) {
      removed.push({ path: grant.path, version: grant.chatVersion, sharedOnly: true });
      delete grant.chatVersion;
      if (grant.session && !this.state.log.info(grant.session)?.meta.telegram) delete grant.session;
    }
  }
  configure(binding: string, projects: ChannelStatus["projects"], mode: Mode = "selected") {
    const routes = this.read(binding);
    if (!routes) throw Error("Unpaired");
    if (mode === "all") {
      if (projects.length) throw Error("Unexpected project list");
      projects = this.indexed(routes)
        .filter((path) => this.valid(path))
        .map((path) => ({ path, access: "edit", chats: true }));
    }
    const blocked = this.excluded(routes);
    const seen = new Set<string>();
    const removed: Revoked[] = [];
    const prior = new Map(routes.projects.map((p) => [p.path, p]));
    const rotations = new Map<string, string>();
    const next = projects.map(({ path, access, chats }) => {
      const previous = prior.get(path);
      // Недоступную папку можно оставить с прежними правами или убрать.
      // Расширение доступа всегда требует актуальной проверки доверия.
      const unchanged = previous?.access === access && !!previous.chatVersion === !!chats;
      if (
        (mode === "selected" && !unchanged && !this.valid(path)) ||
        dirname(path) === path ||
        blocked.has(path) ||
        seen.has(path)
      )
        throw Error("Invalid project");
      seen.add(path);
      const old = previous?.access === access ? previous : undefined;
      const grant: Grant = old ?? {
        path,
        access,
        version: randomUUID(),
        ...(previous?.number && { number: previous.number }),
      };
      this.chatsAllowed(grant, !!chats, removed);
      if (!old && previous) {
        // Смена read/edit сохраняет диалоги, но не задания или кнопки прежней версии.
        rotations.set(previous.version, grant.version);
        const info = previous.session && this.state.log.info(previous.session);
        if (
          info &&
          rootOf(info) === path &&
          (Object.hasOwn(info.meta, "telegram") || (chats && previous.chatVersion))
        )
          grant.session = info.id;
      }
      if (old) prior.delete(path);
      return grant;
    });
    this.chatsAllowed(routes.personal, mode === "all", removed);
    removed.push(...prior.values());
    routes.projectMode = mode;
    routes.projects = next;
    if (routes.selected && !seen.has(routes.selected)) routes.selected = null;
    this.saveGrants(binding, routes, removed, rotations);
    return removed;
  }
  status(status: ChannelStatus): ChannelStatus {
    if (!status.binding) return status;
    const routes = this.read(status.binding);
    if (!routes) return status;
    return {
      ...status,
      control: routes.control,
      projectMode: routes.projectMode,
      projects: this.discover(status.binding, routes).map(({ path, access, chatVersion }) => ({
        path,
        access,
        ...(chatVersion && { chats: true }),
      })),
      ...(routes.selected ? { selected: routes.selected } : {}),
    };
  }
  list(binding: string) {
    const routes = this.read(binding);
    if (!routes) return [];
    const visible = this.discover(binding, routes);
    // Выдаём номер при первом показе и не назначаем его другой папке.
    let last = routes.lastNumber ?? 0;
    for (const p of visible) p.number ??= ++last;
    if (last !== routes.lastNumber) {
      routes.lastNumber = last;
      this.save(binding, routes);
    }
    return [routes.personal, ...[...visible].sort((a, b) => (a.number ?? 0) - (b.number ?? 0))]
      .map((p, index) => ({ p, index: p.number ?? index, name: index ? label(p.path) : "Личное" }))
      .filter(({ p }) => this.valid(p.path));
  }
  select(binding: string, query: string) {
    const matches = this.list(binding).filter(({ p, index, name }) =>
      query.startsWith("#")
        ? query.slice(1) === p.version
        : /^\d+$/.test(query)
          ? String(index) === query
          : name.toLowerCase() === query.toLowerCase(),
    );
    const routes = this.read(binding);
    const target = matches[0];
    if (matches.length !== 1 || !target || !routes) return null;
    routes.selected = target.index === 0 ? null : target.p.path;
    this.save(binding, routes);
    return target.name;
  }
  selected(binding: string) {
    return this.selection(this.read(binding));
  }
  /** A topic pins a conversation without changing the selection in the main bot chat. */
  inTopic(session: string) {
    const routes = new ChannelRoutes(this.state, this.onMove);
    routes.pinned = session;
    return routes;
  }
  private pinned?: string;
  private selection(r: Routes | null) {
    if (this.pinned) {
      const info = this.state.log.info(this.pinned);
      if (!r || !info) return;
      const root = rootOf(info);
      const g = root === r.personal.path ? r.personal : r.projects.find((p) => p.path === root);
      if (!g || !this.valid(g.path)) return;
      return { grant: { ...g, session: this.pinned }, project: g === r.personal ? null : g.path };
    }
    const grant = r?.selected ? r.projects.find((p) => p.path === r.selected) : r?.personal;
    if (!grant || !this.valid(grant.path)) return;
    return { grant, project: r?.selected ?? null };
  }
  location(binding: string) {
    const item = this.selected(binding);
    if (!item) return;
    const info = item.grant.session ? this.state.log.info(item.grant.session) : null;
    const name = label(item.project);
    if (!info || !this.scope(binding, info)) return name;
    const title = this.title(info);
    return name === title ? name : `${name} · ${title}`;
  }
  isCurrent(binding: string, id: string) {
    const r = this.read(binding);
    return (
      (r?.selected ? r.projects.find((p) => p.path === r.selected) : r?.personal)?.session === id
    );
  }
  title(info: SessionInfo) {
    return shortTitle(info.title.replace(/^Telegram · /u, ""), "Чат").replace(
      /^Личное$/u,
      "Без проекта",
    );
  }
  chats(binding: string, page: number, size: number, query?: string) {
    const routes = this.read(binding);
    const selected = this.selection(routes);
    if (!selected || !routes) return;
    const { grant } = selected;
    const rows = this.state.log
      .channels()
      .chats(
        grant.path,
        binding,
        grant.version,
        !!grant.chatVersion,
        (page - 1) * size,
        size + 1,
        query,
      );
    const chats = rows.slice(0, size).flatMap(({ id }) => {
      const info = this.state.log.info(id);
      const scope = info && this.scopeIn(binding, info, routes, grant.path);
      if (!info || !scope) return [];
      return [
        {
          id,
          title: this.title(info),
          active: grant.session === id,
          key: `${scope.version.replaceAll("-", "")}.${id}`,
        },
      ];
    });
    return { ...selected, chats, more: rows.length > size };
  }
  /** A task can be in a different project. Commit both selections together. */
  chooseTask(binding: string, id: string, version: string) {
    if (this.pinned) return false;
    const routes = this.read(binding);
    const info = this.state.log.info(id);
    if (!routes || !info) return false;
    const scope = this.scopeIn(binding, info, routes);
    if (!scope || scope.version !== version) return false;
    const grant = scope.project
      ? routes.projects.find((g) => g.path === scope.project)
      : routes.personal;
    if (!grant || grant.path !== rootOf(info)) return false;
    grant.session = id;
    routes.selected = scope.project;
    this.save(binding, routes);
    return true;
  }
  choose(binding: string, key: string) {
    const routes = this.read(binding);
    if (!routes) return;
    const grant = routes.selected
      ? routes.projects.find((p) => p.path === routes.selected)
      : routes.personal;
    const [version, id] = key.split(".");
    if (!grant || !id || !/^[a-f0-9]{32}\.[a-f0-9]{16}$/i.test(key)) return;
    const info = this.state.log.info(id);
    if (!info || grant.path !== rootOf(info)) return;
    const scope = this.scopeIn(binding, info, routes);
    if (!scope || scope.version.replaceAll("-", "") !== version) return;
    grant.session = id;
    this.save(binding, routes);
    return { info, scope };
  }
  history(binding: string, page: number, size: number, key?: string) {
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 20
    )
      return;
    const routes = this.read(binding);
    if (!routes) return;
    const grant = this.selection(routes)?.grant;
    const info = grant?.session && this.state.log.info(grant.session);
    if (!info || rootOf(info) !== grant.path) return;
    const scope = this.scopeIn(binding, info, routes, grant.path);
    if (!scope) return;
    // Старая кнопка страницы не должна открыть переписку уже другого чата.
    const cursor = historyKey(binding, grant);
    if ((key !== undefined || page > 1) && cursor !== key) return;
    const pairs = dialoguePage(this.state.log, info.id, scope, (page - 1) * size, size + 1);
    return {
      session: info.id,
      title: this.title(info),
      key: cursor,
      more: pairs.length > size,
      pairs: pairs.slice(-size),
    };
  }
  /** channel_jobs.event совпадает с turn_id. После /undo кэш доставки ещё хранит ответ. */
  visibleResult(binding: string, id: string, event: string): boolean {
    const { log } = this.state;
    const info = log.info(id);
    const scope = info && this.scope(binding, info);
    if (!scope || !event) return false;
    if (!scope.shared && !scope.history && !log.channels().standalone(binding, id, event))
      return false;
    for (const { body, result } of log.dialoguePairs(id, (turnId) => turnId === event)) {
      if (body.trim() && result.trim()) return true;
    }
    return false;
  }
  current(binding: string, fresh = false) {
    const routes = this.read(binding);
    if (!routes) return;
    const grant = routes.selected
      ? routes.projects.find((p) => p.path === routes.selected)
      : routes.personal;
    if (!grant || !this.valid(grant.path)) return;
    const info = grant.session && this.state.log.info(grant.session);
    if (!fresh && grant.session)
      return info && this.scopeIn(binding, info, routes, grant.path) ? info.id : undefined;
    if (
      fresh &&
      info &&
      !info.title &&
      info.meta.telegram &&
      this.scopeIn(binding, info, routes, grant.path) &&
      !this.state.log.channels().latest(binding, info.id) &&
      !this.state.log.channels().topicFor(binding, info.id)
    )
      return info.id;
    const id = this.state.log.create(toAbsPath(grant.path), {
      title: "",
      meta: { telegram: { binding, project: routes.selected, version: grant.version } },
    });
    grant.session = id;
    this.save(binding, routes);
    return id;
  }
  scope(binding: string, info: SessionInfo): ChatScope | null {
    const routes = this.read(binding);
    return routes ? this.scopeIn(binding, info, routes) : null;
  }
  // Одно синхронное чтение прав на страницу. При выборе, ходе и доставке
  // проверяем актуальные права заново.
  private scopeIn(
    binding: string,
    info: SessionInfo,
    routes: Routes,
    checkedPath?: string,
  ): ChatScope | null {
    const data = info.meta.telegram as TelegramMeta | undefined;
    const thread = sessionThread(info);
    if (
      !isChatSession(info) ||
      thread?.deletedAt !== undefined ||
      thread?.editPending ||
      (info.meta.thread !== undefined && !thread) ||
      info.meta.forkStatePending
    )
      return null;
    if (!Object.hasOwn(info.meta, "telegram")) {
      const root = rootOf(info);
      const personal = root === routes.personal.path;
      const grant = personal ? routes.personal : routes.projects.find((p) => p.path === root);
      if (
        !grant?.chatVersion ||
        (checkedPath !== grant.path && !this.valid(grant.path)) ||
        (personal && root !== info.workdir) ||
        (root !== info.workdir && !this.valid(info.workdir))
      )
        return null;
      try {
        const profile = readBinding(info.meta)?.record.spec;
        const access = profile && !profile.capabilities.includes("write") ? "read" : grant.access;
        return {
          binding,
          project: personal ? null : grant.path,
          access,
          shared: true,
          version: grant.chatVersion,
          noFiles: personal || (!!profile && !profile.capabilities.includes("read")),
        };
      } catch {
        return null;
      }
    }
    if (!data || binding !== data.binding) return null;
    const grant =
      data.project === null
        ? routes.personal
        : routes.projects.find((p) => p.path === data.project);
    if (
      !grant ||
      grant.version !== data.version ||
      grant.path !== info.workdir ||
      (checkedPath !== grant.path && !this.valid(grant.path))
    )
      return null;
    return {
      binding,
      project: data.project ?? null,
      access: grant.access,
      version: grant.version,
      history: !!grant.chatVersion,
    };
  }
  destination(binding: string, sessionId: string, workdir: string, shared = false) {
    const info = this.state.log.info(sessionId);
    if (
      !info ||
      info.workdir !== workdir ||
      !this.valid(workdir) ||
      sessionThread(info)?.deletedAt !== undefined
    )
      return null;
    const routes = this.read(binding);
    if (!routes) return null;
    // Первое обращение к новому проекту может прийти из планировщика на хосте
    // до открытия /projects. Сам адресат задания по-прежнему выбирается явно.
    const root = rootOf(info);
    if (
      routes.projectMode === "all" &&
      root !== routes.personal.path &&
      !routes.projects.some((p) => p.path === root)
    )
      this.discover(binding, routes);
    if (shared) {
      const scope = this.scopeIn(binding, info, routes, workdir);
      return scope?.shared && (!scope.project || scope.access === "edit")
        ? { id: binding, version: scope.version }
        : null;
    }
    if (Object.hasOwn(info.meta, "telegram")) {
      const scope = this.scopeIn(binding, info, routes, workdir);
      if (!scope || (scope.project && scope.access !== "edit")) return null;
    }
    const grant =
      routes.personal.path === workdir
        ? routes.personal
        : routes.projects.find((p) => p.path === root);
    return grant && (root === workdir || this.valid(root))
      ? { id: binding, version: grant.version }
      : null;
  }
}
