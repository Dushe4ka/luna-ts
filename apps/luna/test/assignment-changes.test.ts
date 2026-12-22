import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  approveAll,
  EventLog,
  FakeProvider,
  Session,
  toAbsPath,
  UndoJournal,
  userStateDir,
} from "@luna/core";
import { buildAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config/config.ts";
import { cleanup, makeEnv } from "./support/server.ts";

for (const conflict of [false, true]) {
  test(`Разработчик: запись в копии, применение по проверенной версии и откат, конфликт=${conflict}`, async () => {
    const { tmp, env } = makeEnv();
    const wd = toAbsPath(join(tmp, "app"));
    mkdirSync(wd);
    const file = join(wd, "answer.txt");
    const config = {
      ...loadConfig({ cli: { workdir: wd }, env, cwd: wd }),
      subagentsAllowWrite: true,
    };
    const log = new EventLog(":memory:");
    const id = log.create(wd);
    const undo = await UndoJournal.open(wd, id, { stateDir: userStateDir(env) });
    const session = Session.open(log, id, { undo });
    const provider = new FakeProvider([
      FakeProvider.call("delegate", {
        key: "builtin-developer",
        goal: "Создай answer.txt",
        done: "Запиши ответ",
      }),
      FakeProvider.call("write_file", { file_path: "answer.txt", content: "42" }),
      FakeProvider.text("Создал"),
      FakeProvider.text("Проверьте"),
    ]);
    const bundle = await buildAgent(config, {
      env,
      provider,
      approver: approveAll,
      journal: null,
      assignmentContext: () => ({ config, root: wd, env }),
    });
    try {
      for await (const _ of bundle.agent.run(session, { text: "Создай" })) {
      }
      expect(existsSync(file)).toBe(false);
      const result = JSON.stringify(provider.requests.at(-1)?.messages);
      expect(result).not.toContain("git apply");
      const ticket = /apply_assignment ticket=([a-f0-9-]+)/.exec(result)?.[1];
      if (!ticket) throw Error(result.slice(-750));
      if (conflict) writeFileSync(file, "вручную");
      const apply = new FakeProvider([
        FakeProvider.call("apply_assignment", { ticket }),
        FakeProvider.text("Проверил"),
      ]);
      provider.stream = apply.stream.bind(apply);
      for await (const _ of bundle.agent.run(session, { text: "Прими" })) {
      }
      expect(readFileSync(file, "utf8")).toBe(conflict ? "вручную" : "42");
      await session.undo();
      expect(existsSync(file)).toBe(conflict);
      if (conflict) expect(readFileSync(file, "utf8")).toBe("вручную");
    } finally {
      await bundle.close();
      log.close();
      cleanup(tmp);
    }
  }, 15000);
}
