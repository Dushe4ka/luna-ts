import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Session, toAbsPath } from "@luna/core";
import { AgentActivity, type AgentRun, toolResultsMessage } from "@luna/protocol";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { historyEntries } from "../src/server/turns.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let tmp: string;
let app: LunaApp;
let session: Session;
let trusted: boolean;
let built: string[];

beforeEach(() => {
  const setup = makeEnv();
  tmp = setup.tmp;
  trusted = true;
  built = [];
  app = makeApp(setup.env, { built, trustCheck: (dir) => trusted && dir === toAbsPath(tmp) });
  session = Session.create(app.state.log, toAbsPath(tmp));
});
afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

function request(id: string, runId?: string) {
  return app.request(`/sessions/${id}/agents${runId ? `/${runId}/stop` : ""}`, {
    method: runId ? "POST" : "GET",
    headers: { authorization: "Bearer t" },
  });
}
async function snapshot(runId?: string) {
  const res = await request(session.id, runId);
  expect(res.status).toBe(200);
  return AgentActivity.parse(await res.json());
}

test("чтение не собирает агента, доверие проверяется и для загруженной сессии", async () => {
  writeFileSync(join(tmp, ".luna.toml"), "[agent]\nmax_parallel = 7\n");
  expect((await request("missing")).status).toBe(404);
  expect(await snapshot()).toEqual({ runs: [], maxParallel: 7 });
  trusted = false;
  expect((await request(session.id)).status).toBe(403);
  expect((await request(session.id, "x")).status).toBe(403);
  expect(built).toEqual([]);
});

test("остановка изолирована, повтор и гонка с завершением безопасны", async () => {
  const rt = await app.state.runtimes.get(session.id, tmp);
  const other = Session.create(app.state.log, toAbsPath(tmp));
  const run: AgentRun = {
    id: "a",
    sessionId: session.id,
    parentId: null,
    childId: null,
    callId: "c",
    name: "researcher",
    dynamic: false,
    background: true,
    status: "running",
    createdAt: 1,
    startedAt: 2,
    endedAt: null,
    maxSteps: 10,
    steps: 1,
  };
  const stopped: string[] = [];
  rt.activity.observe(run, () => stopped.push("a"));
  rt.activity.observe({ ...run, id: "b" }, () => stopped.push("b"));
  expect((await request(other.id, "a")).status).toBe(404);
  expect(stopped).toEqual([]);
  await snapshot("a");
  await snapshot("a");
  rt.activity.observe({ ...run, id: "b", status: "done", endedAt: 3 }, () => stopped.push("b"));
  expect((await snapshot("b")).runs.find((r) => r.id === "b")?.status).toBe("done");
  expect(stopped).toEqual(["a"]);
  expect(built).toEqual([]);
});

test("запуск через бандл сохраняется после выгрузки runtime", async () => {
  const rt = await app.state.runtimes.get(session.id, tmp);
  const { agent, runner } = await rt.bundle();
  await runner.run(agent, rt.session, "researcher", "inspect", { callId: "task1" });
  const activity = await snapshot();
  expect(activity.runs).toHaveLength(1);
  expect(activity.runs[0]).toMatchObject({
    sessionId: session.id,
    callId: "task1",
    status: "done",
  });
  await app.state.runtimes.drop(session.id);
  expect(rt.activity.snapshot()).toEqual([]);
  expect(await snapshot()).toEqual(activity);
  expect(built).toEqual([session.id]);
});

test("история передаёт call_id только для task", () => {
  const message = toolResultsMessage(
    ["task", "execute"].map((name) => ({
      type: "tool_result",
      call_id: `${name}1`,
      name,
      is_error: false,
      content: [{ type: "text", text: "ok" }],
    })),
  );
  session.append("tool_results", { message });
  const entries = historyEntries(session.records());
  expect(entries[0]).toMatchObject({ name: "task", call_id: "task1" });
  expect(entries[1]).not.toHaveProperty("call_id");
});

test("после повторного открытия история task сохраняет run_id вместе с call_id", async () => {
  const runtime = await app.state.runtimes.get(session.id, tmp);
  const message = toolResultsMessage(
    ["task", "execute", "task"].map((name, index) => ({
      type: "tool_result",
      call_id: `call-${index}`,
      ...(index < 2 ? { run_id: `run-${index}` } : {}),
      name,
      is_error: false,
      content: [{ type: "text", text: "ok" }],
    })),
  );
  runtime.session.append("tool_results", { message });
  expect(session.records().at(-1)?.payload.message).toEqual(message);
  await app.state.runtimes.drop(session.id);

  const response = await app.request(
    `/sessions/${session.id}/messages?workdir=${encodeURIComponent(session.workdir)}`,
    { headers: { authorization: "Bearer t" } },
  );
  expect(response.status).toBe(200);
  const { messages } = await response.json();
  expect(messages[0]).toMatchObject({ name: "task", call_id: "call-0", run_id: "run-0" });
  expect(messages[1]).not.toHaveProperty("run_id");
  expect(messages[2]).toMatchObject({ name: "task", call_id: "call-2" });
  expect(messages[2]).not.toHaveProperty("run_id");
});
