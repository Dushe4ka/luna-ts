import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import {
  canonicalPath,
  fail,
  jsonTool,
  ok,
  Policy,
  Rules,
  readFile,
  type Session,
  SlotGate,
  sameSourceFile,
  type Tool,
  userConfigDir,
  Workspace,
} from "@luna/core";
import type { ServerState } from "../server/app.ts";
import { decideFromChannel } from "../server/channel-decisions.ts";
import type { SessionRuntime } from "../server/runtime.ts";
import {
  checkDocument,
  documentFile,
  privateData,
  SCAN_BLOCK,
  sensitiveText,
  streamScanner,
  textScanner,
} from "./attachment.ts";
import { TELEGRAM_DOCUMENT_LIMIT } from "./telegram-limits.ts";

export interface TelegramFile {
  name: string;
  bytes: Uint8Array;
}

/** Транспорт вызывает canSend после ожидания очереди непосредственно перед отправкой снимка. */
export type SendFile = (
  file: TelegramFile,
  canSend: () => boolean,
  signal: AbortSignal,
) => Promise<boolean>;

export const SEND_LIMIT = 3;
const LARGE_FILE = 5 * 1024 * 1024;
const largeFiles = new SlotGate(1);
type FileHost = Pick<ServerState, "env" | "trustCheck">;

const secretNames =
  /(?:^|[-_. ])(?:credentials?|secrets?|tokens?|auth|passwords?|passwd|(?:api[-_ ]?)?keys?|private|id_(?:rsa|dsa|ecdsa|ed25519)|kubeconfig|env|service[-_ ]?account|cookies?|shadow|keychain|keystore|pem|pfx|p12|ssh|netrc|пароли?|пароль|токены?)(?:$|[-_. ])/iu;
const textFile =
  /\.(?:md|txt|log|csv|tsv|rst|py|js|mjs|ts|jsx|tsx|go|rs|java|kt|c|cpp|h|cs|rb|sql|css|html|xml|json|ya?ml|toml)$/i;
const hidden = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "__pycache__",
  "target",
  "venv",
  "system32",
  "windows",
  "system volume information",
  "programdata",
  "proc",
  "sys",
  "dev",
  "desktop.ini",
  "thumbs.db",
  "ntuser.dat",
]);
const SAFE_SIZE = 256 * 1024;
const blocked = "Файл недоступен для Telegram. Проверьте путь и права в Luna.";
class DocumentLimitError extends Error {}

export const safeName = (s: string) =>
  s.length <= 200 &&
  /^[\p{L}\p{M}\p{N}_()-][\p{L}\p{M}\p{N} _().-]*$/u.test(s) &&
  !/[. ]$/.test(s) &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s) &&
  !hidden.has(s.toLowerCase()) &&
  !secretNames.test(s) &&
  !sensitiveText(s);

export function filterTelegramText(text: string): string {
  if (privateData.test(text))
    return "Ответ может содержать секреты. Откройте его в Luna на устройстве.";
  const filtered = text
    // Keep file names and slash commands. A path can contain spaces, so omit the remainder of that line.
    .replace(
      /(^|[\s("'«`=])(?:[a-z]:[\\/]|\\\\|\/(?:[^/\s]+\/|(?:srv|home|root|users|private|tmp|var|opt|mnt|usr|etc|volumes)\b))[^\r\n]*/gim,
      "$1[локальный путь]",
    );
  return filtered;
}

export function safeReply(text: string) {
  const filtered = filterTelegramText(text);
  if (filtered.length <= 3400) return filtered;
  return `${filtered.slice(0, 3330).toWellFormed()}…\nПолный ответ смотрите в Luna на устройстве.`;
}

function pathParts(root: string, path: string, kind: "directory" | "text" | "attachment") {
  if (path.length > 1024 || root === dirname(root) || /^[\\/]{2}/.test(root)) throw Error(blocked);
  const parts = path.split("/");
  if (
    parts.length > 20 ||
    !parts.every(safeName) ||
    (kind !== "directory" &&
      !textFile.test(path) &&
      !(kind === "attachment" && documentFile.test(path)))
  )
    throw Error(blocked);
  return parts;
}

/** No wildcards, parent components, dotfiles, reparse points, links or special files. */
function resolve(workspace: Workspace, path: string, kind: "directory" | "text" | "attachment") {
  const { root } = workspace;
  const parts = pathParts(root, path, kind);
  let current: string = root;
  for (const part of parts) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw Error(blocked);
  }
  if (canonicalPath(current) !== current || workspace.resolve(path) !== current)
    throw Error(blocked);
  return current;
}

const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function fileSource(workspace: Workspace, path: string, kind: "text" | "attachment") {
  const target = resolve(workspace, path, kind);
  const entry = lstatSync(target);
  const { size, dev, ino, mtimeMs, ctimeMs } = entry;
  if (!entry.isFile() || entry.nlink !== 1 || (kind === "text" && size > SAFE_SIZE))
    throw Error(blocked);
  const identity = JSON.stringify([target, dev, ino, size, mtimeMs, ctimeMs]);
  function verify(file: Stats) {
    if (
      !file.isFile() ||
      !sameSourceFile(entry, file) ||
      !sameSourceFile(entry, lstatSync(resolve(workspace, path, kind)))
    )
      throw Error(blocked);
  }
  return { path, target, size, identity, verify };
}

/** Синхронный снимок только для чтения, правок и выдачи по кнопке до 256 КиБ. */
function inspectText(workspace: Workspace, path: string, expectedIdentity?: string) {
  const { target, size, identity, verify } = fileSource(workspace, path, "text");
  if (expectedIdentity !== undefined && identity !== expectedIdentity) throw Error(blocked);
  const fd = openSync(target, READ_FLAGS);
  try {
    const file = fstatSync(fd);
    verify(file);
    const bytes = Buffer.alloc(size);
    if (readSync(fd, bytes) !== size) throw Error(blocked);
    const revision = createHash("sha256").update(identity).update(bytes).digest("hex");
    verify(fstatSync(fd));
    return { target, bytes, mode: file.mode, revision };
  } finally {
    closeSync(fd);
  }
}

interface FileRevision {
  identity: string;
  revision: string;
}

/** До одобрения сканируем поток. После него читаем сразу в буфер отправки,
 * повторяя только проверку ревизии, без повторной распаковки и декодирования. */
async function inspectAttachment(
  source: ReturnType<typeof fileSource>,
  signal?: AbortSignal,
  approved?: FileRevision,
) {
  signal?.throwIfAborted();
  const { path, target, size, identity, verify } = source;
  if (!size || (approved && approved.identity !== identity)) throw Error(blocked);
  const file = await open(target, READ_FLAGS);
  try {
    verify(await file.stat());
    signal?.throwIfAborted();
    // Сообщаем о размере только после успешного открытия на чтение, до выделения буфера.
    if (size > TELEGRAM_DOCUMENT_LIMIT)
      throw new DocumentLimitError(
        `Файл превышает лимит Telegram в ${TELEGRAM_DOCUMENT_LIMIT / 1024 ** 2} МиБ`,
      );
    const hash = createHash("sha256").update(identity);
    const scan = approved ? undefined : streamScanner(path, size);
    const step = scan ? 256 * 1024 : 1024 * 1024;
    const data = Buffer.alloc(scan ? Math.min(step, size) : size);
    let deadline = performance.now() + 5;
    const checkpoint = async () => {
      if (performance.now() >= deadline) {
        await yieldLoop();
        deadline = performance.now() + 5;
      }
      signal?.throwIfAborted();
    };
    for (let offset = 0; offset < size; offset += step) {
      await checkpoint();
      const length = Math.min(step, size - offset);
      const block = scan ? data.subarray(0, length) : data.subarray(offset, offset + length);
      for (let done = 0; done < length; ) {
        const { bytesRead } = await file.read(block, done, length - done, offset + done);
        signal?.throwIfAborted();
        if (!bytesRead) throw Error(blocked);
        done += bytesRead;
      }
      hash.update(block);
      if (scan) {
        for (let pos = 0; pos < length; pos += SCAN_BLOCK) {
          await checkpoint();
          scan(block.subarray(pos, pos + SCAN_BLOCK), offset + pos + SCAN_BLOCK >= size);
        }
      }
    }
    if (!approved && !scan) await checkDocument(path, data, checkpoint);
    verify(await file.stat());
    signal?.throwIfAborted();
    const revision = hash.digest("hex");
    if (approved && approved.revision !== revision) throw Error(blocked);
    return { size, identity, revision, bytes: approved ? data : undefined };
  } finally {
    await file.close();
  }
}

function snapshot(workspace: Workspace, path: string) {
  const { bytes, ...file } = inspectText(workspace, path);
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (bytes.includes(0) || sensitiveText(body)) throw Error(blocked);
  return { ...file, body };
}

export function permissionFiles(state: FileHost, root: string, project: boolean) {
  const paths = [join(userConfigDir(state.env), "config.toml")];
  if (project) paths.push(join(root, ".luna", "permissions.toml"));
  return paths;
}

/** Правила могут сузиться между запросом, нажатием кнопки и запуском инструмента. */
export class TelegramPolicy extends Policy {
  /** Общий агент читает сам. Не храним содержимое и не перечитываем файлы без упоминания. */
  static trackReads(state: FileHost, runtime: SessionRuntime, allowed: () => boolean) {
    const pending = new Map<string, { path: string; identity: string } | null>();
    const completed = new Map<string, string>();
    return {
      start(id: string, raw: unknown) {
        if (pending.has(id)) {
          pending.set(id, null);
          return;
        }
        if (typeof raw !== "string" || pending.size + completed.size >= 24) return;
        try {
          const path = raw.replaceAll("\\", "/").replace(/^\.\//, "");
          const agent = runtime.currentBundle?.agent;
          const policy = agent?.policy;
          const workspace = policy?.workspace;
          if (
            !workspace ||
            workspace.root !== runtime.workdir ||
            agent?.tool("read_file") !== readFile
          )
            return;
          const { identity, size } = fileSource(workspace, path, "text");
          if (size) pending.set(id, { path, identity });
        } catch {
          // Неподходящий для отправки файл не мешает обычному чтению в Desktop.
        }
      },
      finish(id: string, ok: boolean) {
        const item = pending.get(id);
        pending.delete(id);
        if (item && ok) completed.set(item.path, item.identity);
      },
      offers(answer: string) {
        const files = new Map<string, string>();
        for (const [path, identity] of completed) {
          const name = basename(path);
          if (name.length > 48 || !answer.includes(name)) continue;
          try {
            const agent = runtime.currentBundle?.agent;
            const policy = agent?.policy;
            const workspace = policy?.workspace;
            const profile = runtime.binding()?.record.ref;
            const main = !profile || (profile.scope === "builtin" && profile.id === "main");
            const args = { file_path: path };
            if (
              !workspace ||
              !policy ||
              policy.planning ||
              (!main && !agent?.tool("publish_file")) ||
              !allowed() ||
              policy.check(readFile, args).action !== "allow" ||
              policy.rules.match("send_file", args) === "deny" ||
              !canOfferFile(state, workspace.root, path)
            )
              continue;
            // Проверяем идентичность с начала read_file до чтения по дескриптору.
            const { bytes, revision } = inspectText(workspace, path, identity);
            textScanner()(bytes, true);
            files.set(path, revision);
          } catch {
            // Изменение файла или недоступная политика снимает только эту кнопку.
          }
        }
        return files;
      },
    };
  }

  constructor(
    workspace: Workspace,
    private readonly state: FileHost,
    private readonly project: boolean,
  ) {
    super({
      access: "ask",
      rules: Rules.load(permissionFiles(state, workspace.root, project)),
      workspace,
    });
  }

  permitsTransfer(workspace: Workspace, path: string) {
    return (
      this.project &&
      this.workspace === workspace &&
      currentAccess(this.state, workspace.root, path, this.rules.foldCase)
    );
  }
}

function currentAccess(state: FileHost, root: string, path: string, foldCase = false) {
  if (state.trustCheck?.(root) !== true || canonicalPath(root) !== root) return false;
  const rules = Rules.load(permissionFiles(state, root, true));
  rules.foldCase = foldCase || process.platform === "darwin" || process.platform === "win32";
  const args = { file_path: path };
  const read = rules.match("read_file", args);
  return read !== "deny" && read !== "ask" && rules.match("send_file", args) !== "deny";
}

/** Для уже подготовленного снимка проверяем только права. Доступ канала проверяет шлюз. */
export function canOfferFile(state: FileHost, root: string, path: string): boolean {
  try {
    pathParts(root, path, "text");
    return currentAccess(state, root, path);
  } catch {
    return false;
  }
}

/** Кнопка хранит только путь и ревизию успешного read_file. */
export function offeredFile(
  state: FileHost,
  dir: string,
  path: string,
  revision: string,
): TelegramFile | null {
  try {
    if (!revision || !canOfferFile(state, dir, path)) return null;
    const file = inspectText(new Workspace(dir), path);
    if (file.revision !== revision || !file.bytes.length) return null;
    textScanner()(file.bytes, true);
    return { name: basename(path), bytes: file.bytes };
  } catch {
    return null;
  }
}

// Session.decide доступен и в Desktop. Только кнопка Telegram отмечает конкретный
// запрос как разрешённый для передачи. Решения одного чата в ядре идут последовательно.
export interface FileApproval {
  call?: string;
  fromRequest?: boolean;
}
const awaitingFile = new WeakMap<Session, FileApproval>();

export function registerFileApproval(session: Session): FileApproval {
  const approval: FileApproval = {};
  awaitingFile.set(session, approval);
  return approval;
}

export function canSendLiteral(session: Session) {
  return awaitingFile.get(session)?.fromRequest === true;
}

export function approveTelegramFile(session: Session, call: string): void {
  const approval = awaitingFile.get(session);
  if (!approval || !session.pendingApprovals().includes(call)) throw Error(blocked);
  decideFromChannel(session, call, { type: "approve" });
  approval.call = call;
  awaitingFile.delete(session);
}

export function attachmentTool(
  workspace: Workspace,
  policy: Policy,
  allowed: () => boolean,
  sendFile: SendFile,
  budget: { requests: number },
): Tool {
  const pending = new Map<string, FileRevision & { session: Session; approval: FileApproval }>();
  const tool: Tool = {
    ...jsonTool({
      name: "send_file",
      description: `Send one project file as a Telegram attachment on explicit user request only. Relative path, up to ${TELEGRAM_DOCUMENT_LIMIT / 1024 ** 2} MiB, at most ${SEND_LIMIT} attachment requests per turn in total. Requires separate Telegram confirmation.`,
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
      mutating: true,
      describe: () => "Отправить файл в Telegram",
      async run({ file_path }, ctx) {
        const token = ctx.operationRevision;
        const request = token && pending.get(token);
        if (token) pending.delete(token);
        if (
          !request ||
          request.session !== ctx.session ||
          !request.approval.call ||
          request.approval.call !== ctx.callId ||
          ctx.signal.aborted ||
          typeof file_path !== "string"
        )
          return fail("Подтвердите отправку в Telegram.");
        const canSend = () => !ctx.signal.aborted && canTransfer(file_path);
        try {
          return await withFile(file_path, ctx.signal, async (source) => {
            const { bytes } = await inspectAttachment(source, ctx.signal, request);
            if (!bytes || !canSend()) return fail("Файл изменился или доступ отозван.");
            try {
              if (await sendFile({ name: basename(file_path), bytes }, canSend, ctx.signal))
                return ok("Файл отправлен в Telegram.");
            } catch {
              // Транспорт может включать в ошибку адрес с токеном. Не возвращаем его модели.
            }
            return fail("Доставка файла не подтверждена. Не повторяйте отправку автоматически.");
          });
        } catch {
          return fail(blocked);
        }
      },
    }),
    async reviewOperation(session, { file_path }, signal) {
      if (budget.requests >= SEND_LIMIT) throw Error("Достигнут лимит отправок за ход.");
      if (typeof file_path !== "string" || session.workdir !== workspace.root) throw Error(blocked);
      const { size, identity, revision } = await withFile(file_path, signal, (source) =>
        inspectAttachment(source, signal),
      ).catch((error) => {
        signal?.throwIfAborted();
        if (error instanceof DocumentLimitError && canTransfer(file_path)) throw error;
        throw Error(blocked);
      });
      signal?.throwIfAborted();
      if (!canTransfer(file_path)) throw Error(blocked);
      // За время проверки могло поступить другое подтверждение из общей квоты.
      if (budget.requests >= SEND_LIMIT) throw Error("Достигнут лимит отправок за ход.");
      const token = randomUUID();
      const approval = registerFileApproval(session);
      pending.set(token, { session, identity, revision, approval });
      budget.requests++;
      return {
        revision: token,
        description: `Отправить в Telegram файл «${file_path}» (${size} байт)?`,
      };
    },
  };

  // Один крупный буфер на процесс. Проверка отпускает слот до показа кнопки,
  // повторное чтение держит его до завершения передачи снимка.
  async function withFile<T>(
    path: string,
    signal: AbortSignal | undefined,
    use: (source: ReturnType<typeof fileSource>) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!canTransfer(path)) throw Error(blocked);
    const source = fileSource(workspace, path, "attachment");
    if (source.size <= LARGE_FILE || source.size > TELEGRAM_DOCUMENT_LIMIT) return use(source);
    const release = await largeFiles.acquire(signal);
    try {
      signal?.throwIfAborted();
      if (!canTransfer(path)) throw Error(blocked);
      return await use(source);
    } finally {
      release();
    }
  }

  function canTransfer(path: string): boolean {
    try {
      return (
        allowed() &&
        !policy.planning &&
        policy.check(readFile, { file_path: path }).action === "allow" &&
        policy.check(tool, { file_path: path }).action === "ask" &&
        (!(policy instanceof TelegramPolicy) || policy.permitsTransfer(workspace, path))
      );
    } catch {
      return false;
    }
  }
  return tool;
}

export function projectTools(
  workspace: Workspace,
  canEdit: boolean,
  allowed: () => boolean,
  policy: Policy,
  sendFile?: SendFile,
  onRead?: (path: string, revision: string) => void,
  budget = { requests: 0 },
): Tool[] {
  const { root } = workspace;
  const seen = new Map<string, string>();
  const read = jsonTool({
    name: "read_file",
    description: "Read a project text file (max 256 KiB) with line numbers. start is 1-based.",
    properties: { file_path: { type: "string" }, start: { type: "integer" } },
    required: ["file_path"],
    mutating: false,
    describe: () => "Чтение файла",
    async run({ file_path, start }) {
      try {
        if (!allowed() || typeof file_path !== "string") return fail(blocked);
        const { body, revision } = snapshot(workspace, file_path);
        seen.set(file_path, revision);
        if (
          onRead &&
          body &&
          policy.rules.match("send_file", { file_path }) !== "deny" &&
          policy.check(read, { file_path }).action === "allow" &&
          allowed()
        )
          onRead(file_path, revision);
        const offset = typeof start === "number" ? Math.max(0, start - 1) : 0;
        return ok(
          body
            .split("\n")
            .slice(offset, offset + 150)
            .map((line, i) => `${offset + i + 1} ${line}`)
            .join("\n")
            .slice(0, 12000),
        );
      } catch {
        return fail(blocked);
      }
    },
  });
  const list = jsonTool({
    name: "list_files",
    description: "List allowed project files or folders. Omit directory for project root.",
    properties: { directory: { type: "string" } },
    mutating: false,
    describe: () => "Файлы проекта",
    async run({ directory }) {
      try {
        if (!allowed()) return fail(blocked);
        const path = typeof directory === "string" && directory !== "." ? directory : "";
        const entries = readdirSync(path ? resolve(workspace, path, "directory") : root, {
          withFileTypes: true,
        });
        const labels: string[] = [];
        for (const e of entries.slice(0, 500)) {
          if (!safeName(e.name) || e.isSymbolicLink()) continue;
          const file_path = path ? `${path}/${e.name}` : e.name;
          if (policy.check(read, { file_path }).action !== "allow") continue;
          if (e.isDirectory()) labels.push(`${e.name}/`);
          else if (
            e.isFile() &&
            (textFile.test(e.name) ||
              (sendFile &&
                documentFile.test(e.name) &&
                policy.rules.match("send_file", { file_path }) !== "deny"))
          )
            labels.push(e.name);
          if (labels.length >= 100) break;
        }
        return ok(labels.join("\n").slice(0, 4500));
      } catch {
        return fail(blocked);
      }
    },
  });
  // Parse only. Never import the project or run its scripts, dependencies or hooks.
  const check = jsonTool({
    name: "check_file",
    description:
      "Check JSON or JS/TS syntax without executing code. Optionally assert the presence of a literal substring in a text file. Not a test suite.",
    properties: { file_path: { type: "string" }, contains: { type: "string" } },
    required: ["file_path"],
    mutating: false,
    describe: () => "Проверка файла",
    async run({ file_path, contains }) {
      if (
        !allowed() ||
        typeof file_path !== "string" ||
        policy.check(read, { file_path }).action !== "allow"
      )
        return fail(blocked);
      let body: string;
      try {
        body = snapshot(workspace, file_path).body;
      } catch {
        return fail(blocked);
      }
      const literal = typeof contains === "string" && contains.length > 0;
      if (literal && !body.includes(contains)) return fail("Проверяемый фрагмент не найден.");
      const ext = file_path.split(".").pop()?.toLowerCase();
      try {
        if (ext === "json") JSON.parse(body);
        else if (ext === "js" || ext === "mjs" || ext === "jsx" || ext === "ts" || ext === "tsx") {
          new Bun.Transpiler({ loader: ext === "mjs" ? "js" : ext }).scan(body);
        } else
          return literal ? ok("Фрагмент найден.") : fail("Для этого формата укажите contains.");
      } catch {
        return fail("Не удалось разобрать синтаксис файла.");
      }
      return ok(literal ? "Синтаксис проверен, фрагмент найден." : "Синтаксис проверен.");
    },
  });
  const tools = [list, read, check];
  if (sendFile) tools.push(attachmentTool(workspace, policy, allowed, sendFile, budget));
  if (!canEdit) return tools;
  // Hash binds the preview, the original file and the one-use approval. No create/delete/execute.
  function proposal(args: Record<string, unknown>) {
    const { file_path: path, old_string: before, new_string: after } = args;
    if (
      !allowed() ||
      typeof path !== "string" ||
      typeof before !== "string" ||
      typeof after !== "string" ||
      !before ||
      before === after ||
      before.length + after.length + path.length > 2000 ||
      privateData.test(after) ||
      /[\u202a-\u202e\u2066-\u2069]/u.test(before + after) ||
      policy.check(read, { file_path: path }).action !== "allow"
    )
      throw Error(blocked);
    const current = snapshot(workspace, path);
    if (current.revision !== seen.get(path) || current.body.split(before).length !== 2)
      throw Error(blocked);
    const next = current.body.replace(before, () => after);
    if (privateData.test(next) || Buffer.byteLength(next) > SAFE_SIZE) throw Error(blocked);
    const revision = createHash("sha256")
      .update(JSON.stringify([path, before, after, current.revision]))
      .digest("hex");
    return {
      ...current,
      next,
      path,
      revision,
      description: `Изменить ${path}?\n− ${before}\n+ ${after}`,
    };
  }
  const edit: Tool = {
    ...jsonTool({
      name: "edit_file",
      description:
        "After reading a file propose one small, unique text replacement for confirmation.",
      properties: {
        file_path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
      },
      required: ["file_path", "old_string", "new_string"],
      mutating: true,
      describe: () => "Правка по согласованию",
      async run(args, ctx) {
        try {
          const p = proposal(args);
          if (ctx.signal.aborted || ctx.operationRevision !== p.revision)
            return fail("Подтверждение устарело.");
          const tmp = join(dirname(p.target), `.luna-${randomUUID()}`);
          writeFileSync(tmp, p.next, { flag: "wx", mode: p.mode & 0o777 });
          try {
            if (proposal(args).revision !== p.revision) throw Error(blocked);
            renameSync(tmp, p.target);
          } catch {
            unlinkSync(tmp);
            return fail(blocked);
          }
          seen.delete(p.path);
          return ok("Правка применена.");
        } catch {
          return fail("Файл изменился или недоступен. Прочитайте его заново.");
        }
      },
    }),
    reviewOperation(_session, args) {
      try {
        const { description, revision } = proposal(args);
        return { description, revision };
      } catch {
        return {
          description: "Правка недоступна. Откажитесь и попросите прочитать файл заново.",
          revision: "invalid",
        };
      }
    },
  };
  return [...tools, edit];
}
