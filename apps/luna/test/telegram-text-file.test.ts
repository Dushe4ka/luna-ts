import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FakeProvider,
  RateGate,
  type ScriptItem,
  Session,
  toAbsPath,
  userConfigDir,
} from "@luna/core";
import { remoteAgent } from "../src/channels/agent.ts";
import { approveTelegramFile, type TelegramFile } from "../src/channels/files.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let app: LunaApp;
let session: Session;
let tmp: string;
let root: ReturnType<typeof toAbsPath>;

beforeEach(() => {
  const fixture = makeEnv("telegram-text-");
  tmp = fixture.tmp;
  root = toAbsPath(tmp);
  app = makeApp(fixture.env, { trustCheck: (dir) => dir === root });
  session = Session.create(app.state.log, root);
});
afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

const create = (filename: string, content: string, id = "create") =>
  FakeProvider.call("send_text_file", { filename, content }, id);

async function run(
  script: ScriptItem[],
  options: {
    project?: boolean;
    scheduled?: boolean;
    noFiles?: boolean;
    afterApproval?: () => void;
    beforeUpload?: () => void;
    desktop?: boolean;
  } = {},
) {
  const sent: TelegramFile[] = [];
  const prompts: string[] = [];
  const provider = new FakeProvider([...script, FakeProvider.text("Готово")]);
  const agent = remoteAgent(
    app.state,
    session,
    root,
    {
      binding: "phone",
      version: "1",
      project: options.project ? root : null,
      access: "read",
      noFiles: options.noFiles ?? !options.project,
    },
    () => true,
    !!options.scheduled,
    new RateGate(null),
    { provider, model: "fake" },
    async (file, canSend) => {
      options.beforeUpload?.();
      if (!canSend()) return false;
      sent.push(file);
      return true;
    },
  );
  for await (const event of agent.run(session, { text: "Создай текстовый файл и отправь мне" })) {
    if (event.event !== "approval_needed") continue;
    for (const request of event.value.action_requests) {
      expect(request.suggested_rule).toBe("");
      prompts.push(request.description);
      if (options.desktop) session.decide(request.call_id, { type: "approve" });
      else approveTelegramFile(session, request.call_id);
      options.afterApproval?.();
    }
  }
  expect(provider.requests).toHaveLength(script.length + 1);
  return { sent, prompts, tools: provider.requests[0]?.tools.map((t) => t.name) };
}

test("личное вложение сохраняет UTF-8, пробелы и строки, не читает и не перезаписывает файл с тем же именем", async () => {
  const name = "Привет, я Луна.txt";
  const content = "  Привет, я Луна 🌙\r\nВторая строка.\n";
  writeFileSync(join(root, name), "Старая версия");
  const { sent, prompts, tools } = await run([create(name, content)]);
  expect(tools).toContain("send_text_file");
  expect(tools).not.toContain("send_file");
  expect(tools).not.toContain("read_file");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("Привет, я Луна");
  expect(prompts[0]).toContain(`${Buffer.byteLength(content)} байт`);
  expect(sent).toEqual([{ name, bytes: Buffer.from(content) }]);
  expect(readFileSync(join(root, name), "utf8")).toBe("Старая версия");
});

test("граница нового документа в байтах UTF-8, короткое подтверждение", async () => {
  const content = "я".repeat(128 * 1024);
  const { sent, prompts } = await run([
    create("итог.md", content),
    create("итог.txt", `${content}!`, "larger"),
  ]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]?.length).toBeLessThan(300);
  expect(sent[0]?.bytes.byteLength).toBe(256 * 1024);
  expect(sent).toHaveLength(1);
});

test("новое вложение не позволяет указать путь, двоичные данные или секрет", async () => {
  const { sent, prompts } = await run([
    create("../a.txt", "hello"),
    create("пуск.exe", "hello", "exe"),
    create("log.txt", "api_key = abc123456789", "secret"),
    create("итог.csv", "x\0y", "zero"),
    create("документ.txt", `${"а".repeat(4000)}\n/home/test/report.txt`, "local"),
    create("пусто.txt", "   ", "empty"),
  ]);
  expect(prompts).toEqual([]);
  expect(sent).toEqual([]);
});

test("запросы проекта и новые документы используют общий лимит за ход", async () => {
  writeFileSync(join(root, "документ.txt"), "старый");
  const { sent, prompts } = await run(
    [
      create("отчёт.csv", "план,факт\n100,82"),
      FakeProvider.call("send_file", { file_path: "документ.txt" }, "existing"),
      create("отчёт.tsv", "план\tфакт\n100\t82", "third"),
      create("ещё.txt", "четвёртый", "fourth"),
    ],
    { project: true },
  );
  expect(sent.map((f) => f.name)).toEqual(["отчёт.csv", "документ.txt", "отчёт.tsv"]);
  expect(prompts).toHaveLength(3);
});

test("подтверждение с компьютера не разрешает передачу нового документа в Telegram", async () => {
  const { sent, prompts } = await run([create("тест.txt", "Привет")], { desktop: true });
  expect(prompts).toHaveLength(1);
  expect(sent).toEqual([]);
});

test("доступ перепроверяется после подтверждения и непосредственно перед загрузкой", async () => {
  const home = userConfigDir(app.state.env);
  mkdirSync(home, { recursive: true });
  const config = join(home, "config.toml");
  for (const step of ["afterApproval", "beforeUpload"]) {
    writeFileSync(config, "");
    const { sent, prompts } = await run([create("отчёт.txt", "Привет", step)], {
      [step]: () => writeFileSync(config, '[permissions]\ndeny = ["send_file:*"]'),
    });
    expect(prompts).toHaveLength(1);
    expect(sent).toEqual([]);
  }
});

test("задания по расписанию и проект без доступа к файлам не получают инструменты отправки", async () => {
  for (const opts of [{ scheduled: true }, { project: true, noFiles: true }]) {
    const { tools } = await run([], opts);
    expect(tools).not.toContain("send_text_file");
    expect(tools).not.toContain("send_file");
  }
});
