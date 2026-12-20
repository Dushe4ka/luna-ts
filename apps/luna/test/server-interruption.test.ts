import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, jsonTool, ok, Session, toAbsPath } from "@luna/core";
import { dbPath } from "../src/store.ts";
import { cleanup, makeApp, makeEnv, readSse, serve } from "./support/server.ts";

for (const restart of [false, true]) {
  test(`после записи и обрыва SSE ${restart ? "перезапуск" : "переподключение"} не повторяет действие`, async () => {
    const { tmp, env } = makeEnv();
    const workdir = join(tmp, "project");
    mkdirSync(workdir);
    const file = join(workdir, "writes.txt");
    const written = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let writes = 0;
    const tool = jsonTool({
      name: "append_once",
      description: "Append a line",
      properties: {},
      mutating: true,
      describe: () => "append",
      async run() {
        writes++;
        appendFileSync(file, "written\n");
        written.resolve();
        await release.promise;
        return ok("saved");
      },
    });
    const options = { default: [FakeProvider.call(tool.name, {}), FakeProvider.text("done")] };
    let app = makeApp(env, options);
    let server = serve(app);
    try {
      const { id } = Session.create(app.state.log, toAbsPath(workdir));
      const base = `/sessions/${id}`;
      const attach = async () => {
        const runtime = await app.state.runtimes.get(id, workdir);
        (await runtime.bundle()).agent.addTools([tool]);
      };
      await attach();
      const json = { workdir, content: "запиши", client_message_id: crypto.randomUUID() };
      const send = () => server.fetch(`${base}/messages`, { method: "POST", json });
      const first = await readSse(await send(), async (event) => {
        if (event.event !== "turn_started") return false;
        await written.promise;
        return true; // Закрываем поток после записи, пока инструмент ещё не вернул результат.
      });
      expect(first.at(-1)?.event).toBe("turn_started");
      expect(writes).toBe(1);
      const after = first.at(-1)?.index;
      if (restart) {
        // Снимок до shutdown, чтобы в нём не оказалось штатной отмены и её результата.
        const snapshot = join(tmp, "restart.db");
        const db = new Database(dbPath(env));
        try {
          db.query("VACUUM INTO ?").run(snapshot);
        } finally {
          db.close();
        }
        await server.close();
        app = makeApp({ ...env, LUNA_DB: snapshot }, options);
        server = serve(app);
        await attach();
        const list = await server.fetch("/sessions?all=1");
        expect(await list.json()).toMatchObject({
          sessions: [{ id, status: "error", error: "interrupted by a restart", running: false }],
        });
        expect(await readSse(await server.fetch(`${base}/events?after=${after}`))).toEqual([]);
      } else {
        const replay = await readSse(
          await server.fetch(`${base}/events?after=${after}`),
          (event) => {
            if (event.event === "tool_started") release.resolve();
            return false;
          },
        );
        expect(replay.filter((e) => e.event === "tool_finished")).toMatchObject([
          { name: tool.name, ok: true },
        ]);
        expect(replay.at(-1)?.event).toBe("turn_done");
      }
      const duplicate = await send();
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({ error: "submission_exists" });
      const records = app.state.log.records(id);
      expect(records.filter((r) => r.type === "turn_started")).toHaveLength(1);
      expect(records.filter((r) => r.type === "tool_results")).toHaveLength(restart ? 0 : 1);
      expect(records.filter((r) => r.type === "turn_done")).toHaveLength(restart ? 0 : 1);
      expect(writes).toBe(1);
      expect(readFileSync(file, "utf8")).toBe("written\n");
    } finally {
      release.resolve();
      await server.close();
      cleanup(tmp);
    }
  });
}
