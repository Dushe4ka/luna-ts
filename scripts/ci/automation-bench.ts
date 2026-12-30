/** Сравнение в двух отдельных процессах. Нужны только локальный тег и установленные зависимости. */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toAbsPath } from "../../packages/core/src/platform/paths.ts";
import { runArgv } from "../../packages/core/src/platform/process.ts";

const root = resolve(import.meta.dir, "../..");
export function p95(ms: readonly number[]): number {
  if (ms.length < 20 || ms.some((x) => !Number.isFinite(x) || x < 0))
    throw Error("Для p95 нужно ≥20 корректных задержек");
  return [...ms].sort((a, b) => a - b)[Math.ceil(ms.length * 0.95) - 1] as number;
}

export const acceptanceSamples = 70;
export interface StartupSample {
  makeAppMs: number;
  emptyMs: number;
  open100Ms: number;
}

export function startupP95(rows: readonly StartupSample[]) {
  return {
    makeApp: p95(rows.map((r) => r.makeAppMs)),
    getEmpty: p95(rows.map((r) => r.emptyMs)),
    get100: p95(rows.map((r) => r.open100Ms)),
  };
}

/** До создания напоминаний нагрузка одинакова. Объединяем замеры внутри одной серии. */
export function pooledStartupP95(groups: readonly (readonly StartupSample[])[]) {
  if (groups.length !== 3 || groups.some((rows) => rows.length !== acceptanceSamples))
    throw Error("Нужны три полных набора замеров запуска");
  return startupP95(groups.flat());
}

/** Два независимых набора по три серии. В каждом сравниваем медианы, без округления. */
export function compareSeries(base: number[], candidate: number[]) {
  const medians = (values: number[]) => {
    if (values.length !== 6 || values.some((n) => !Number.isFinite(n) || n <= 0))
      throw Error("Нужны шесть валидных измерений");
    return [0, 3].map((i) => values.slice(i, i + 3).sort((a, b) => a - b)[1] as number);
  };
  const previous = medians(base),
    current = medians(candidate);
  const changes = previous.map((n, i) => ({ base: n, candidate: current[i] as number }));
  return { changes, blocked: changes.every(({ base, candidate }) => candidate * 100 > base * 115) };
}

// В паре каждый процесс ждёт и свои измерения, и измерения соседа, включая диск на Windows.
export const pairTimeoutMs = 420_000;

/** Порядок AB, BA, AB, BA. Маркер предыдущей точки появляется после её полной очистки. */
export async function withPairedSamples(
  dir: string,
  first: boolean,
  measure: (next: () => Promise<void>) => Promise<void>,
  timeoutMs = 60_000,
) {
  const signal = (name: string | number) => mkdirSync(join(dir, String(name)));
  const wait = async (name: string | number) => {
    const marker = join(dir, String(name));
    const deadline = performance.now() + timeoutMs;
    while (!existsSync(marker)) {
      if (performance.now() >= deadline) throw Error(`Таймаут парного замера: ${name}`);
      await Bun.sleep(2);
    }
  };
  // Импорт модулей второго процесса должен закончиться до первого прогрева.
  signal(first ? "a" : "b");
  await wait(first ? "b" : "a");
  let index = 0;
  let slot = -1;
  await measure(async () => {
    if (slot >= 0) signal(slot);
    const leads = first === (index % 2 === 0);
    slot = 2 * index + (leads ? 0 : 1);
    index++;
    if (slot > 0) await wait(slot - 1);
  });
  if (slot >= 0) {
    signal(slot);
    await wait(2 * index - 1);
  }
}

async function run(
  cwd: string,
  argv: string[],
  home: string,
  env: Record<string, string> = {},
  signal?: AbortSignal,
) {
  const result = await runArgv(argv, {
    cwd: toAbsPath(cwd),
    env: {
      PATH: process.env.PATH,
      HOME: home,
      ...(process.platform === "win32"
        ? {
            USERPROFILE: home,
            APPDATA: home,
            LOCALAPPDATA: home,
            SystemRoot: process.env.SystemRoot,
            TEMP: home,
            TMP: home,
            PATHEXT: process.env.PATHEXT,
          }
        : {}),
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_STATE_HOME: join(home, "state"),
      LUNA_DB: join(home, "luna.db"),
      ...env,
    },
    signal,
    timeoutMs: env.LUNA_BENCH_PAIR ? pairTimeoutMs + 30_000 : 210000,
    stderr: "separate",
    maxOutput: 16 * 1024 * 1024,
  });
  if (result.exitCode !== 0 || result.truncated || result.timedOut || result.aborted)
    throw Error(`${result.stderrText} ${result.output}`);
  return result.output;
}

type Version = "base" | "candidate";

async function runFixture(
  temp: string,
  which: Version,
  waits: string,
  extended: boolean,
  pair?: { dir: string; first: boolean; signal: AbortSignal },
) {
  const dir = join(temp, which);
  const timing = waits === "latency";
  const test = join(
    dir,
    timing ? "scripts/ci/automation-bench.test.ts" : "apps/luna/test/measure.test.ts",
  );
  return run(
    dir,
    [process.execPath, "test", test],
    mkdtempSync(join(temp, "home-")),
    {
      WAITS: waits,
      CANDIDATE: which === "base" ? "0" : "1",
      LUNA_BENCH_EXTENDED: extended ? "1" : "0",
      LUNA_BENCH_LATENCY: timing ? "1" : "0",
      ...(pair && { LUNA_BENCH_PAIR: pair.dir, LUNA_BENCH_FIRST: pair.first ? "1" : "0" }),
    },
    pair?.signal,
  );
}

async function pairedLatency(temp: string, order: Version[]) {
  const dir = mkdtempSync(join(temp, "pair-"));
  const controller = new AbortController();
  const workers = order.map(async (which, i) => {
    const out = await runFixture(temp, which, "latency", true, {
      dir,
      first: i === 0,
      signal: controller.signal,
    });
    return [which, out] as const;
  });
  try {
    return new Map(await Promise.all(workers));
  } catch (error) {
    // На Windows нельзя удалять временные профили до выхода обоих процессов.
    controller.abort();
    await Promise.allSettled(workers);
    throw error;
  }
}
const baseline = "desktop-v0.1.18";
async function prepare(temp: string, dir: string, base: boolean) {
  mkdirSync(dir, { recursive: true });
  const paths = ["apps/luna", "packages", "package.json", "tsconfig.json"];
  if (base) {
    const archive = "base.tar";
    await run(
      root,
      ["git", "archive", "--format=tar", "-o", join(temp, archive), baseline, ...paths],
      temp,
    );
    await run(temp, ["tar", "-xf", archive, "-C", "base"], temp);
  } else {
    const files = (
      await run(
        root,
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...paths],
        temp,
      )
    )
      .split("\0")
      .filter(Boolean);
    for (const file of files) {
      if (!existsSync(join(root, file))) continue;
      const dest = join(dir, file);
      mkdirSync(resolve(dest, ".."), { recursive: true });
      copyFileSync(join(root, file), dest);
    }
  }
  for (const sub of [
    "",
    "apps/luna",
    ...readdirSync(join(dir, "packages")).map((x) => `packages/${x}`),
  ]) {
    const dest = join(dir, sub, "node_modules"),
      src = join(root, sub, "node_modules");
    if (!existsSync(src)) continue;
    mkdirSync(join(dest, "@luna"), { recursive: true });
    // В изолированной установке Bun путь @scope/pkg уже является ссылкой.
    // Указываем на каталог пакета напрямую, без вложенных junction на Windows.
    for (const name of readdirSync(src)) {
      if (name.startsWith(".") || name === "@luna") continue;
      if (name.startsWith("@")) {
        mkdirSync(join(dest, name), { recursive: true });
        for (const pkg of readdirSync(join(src, name))) {
          symlinkSync(realpathSync(join(src, name, pkg)), join(dest, name, pkg), "junction");
        }
      } else {
        symlinkSync(realpathSync(join(src, name)), join(dest, name), "junction");
      }
    }
    for (const name of readdirSync(join(dir, "packages")))
      symlinkSync(join(dir, "packages", name), join(dest, "@luna", name), "junction");
  }
}
const fixture = `
import {Database} from "bun:sqlite";
import {test,jest,expect} from "bun:test";
import {makeApp,makeEnv,cleanup} from "./support/server.ts";
import {shutdown} from "../src/server/app.ts";
import {canonicalPath,toAbsPath} from "@luna/core";
import {scheduleLocal} from "@luna/protocol";
import {readdirSync,statSync} from "node:fs";
import {join} from "node:path";
function size(dir){return readdirSync(dir,{withFileTypes:true}).reduce((sum,f)=>{const p=join(dir,f.name);return sum+(f.isDirectory()?size(p):statSync(p).size)},0)}
test("bench",async()=>{
const root=makeEnv("automation-bench-");
const built=[];
const original=globalThis.fetch;
let fetchAttempts=0;
globalThis.fetch=Object.assign(async()=>{fetchAttempts++;throw Error("Network disabled")},original);
const start=performance.now();
const app=makeApp({...root.env,LUNA_PLUGIN_MODE:"local",LUNA_AUTOMATIONS_V1:process.env.CANDIDATE},{built});
const openMs=performance.now()-start;
const {state}=app;
const now=Date.now();
const due=now+3600000;
const id="b";
state.log.create(toAbsPath(canonicalPath(root.tmp)),{id});
let unsubscribe;
jest.useFakeTimers({now});
try{
const count=process.env.WAITS==="empty"?0:100;
const expected=[], received=[];
if(process.env.WAITS==="0"){
  const runtime=await state.runtimes.get(id,root.tmp);
  unsubscribe=state.manager.subscribe(id,event=>{
    if(event.event==="text_delta") received.push(event.text);
  });
  for(let i=0;i<count;i++){
    const text="тест "+i;
    expected.push(text);
    state.planner.create(state,runtime,{
      title:"Замер",text,kind:"reminder",delivery:"local",notify:false,
      rule:{type:"once",...scheduleLocal(due,"UTC",true),atMs:due},zone:"UTC",miss:"once"
    },"manual");
  }
}else if(process.env.WAITS==="1"){
  for(let i=0;i<count;i++){
    const graph={nodes:[
      {nodeId:"start",type:"delay",config:{seconds:3600},version:1,inputs:{}},
      {nodeId:"result",type:"notify",config:{text:"готово",target:"chat"},version:1,inputs:{}}
    ],edges:[{from:{nodeId:"start",port:"out"},to:{nodeId:"result",port:"in"}}]};
    const draft=state.automations.save(id,{
      requestId:"create"+i,title:"Проверка "+i,baseVersion:0,expectedRevision:0,expectedDraftRevision:0,
      content:{schemaVersion:1,settings:{},permissions:[],dependencies:[],graph}
    });
    state.automations.publish(id,draft.draftId,{
      automationId:draft.automationId,expectedDraftRevision:draft.revision,
      expectedRevision:draft.definitionRevision,baseVersion:0,confirmed:true,requestId:"publish"+i
    });
  }
}
state.planner.start(state);
const timers=jest.getTimerCount();
jest.useRealTimers();
const t=Bun.nanoseconds();
for(let i=0;i<100;i++) state.planner.tick(state,now+500);
const idle100TicksMs=(Bun.nanoseconds()-t)/1e6;
const cpu=process.cpuUsage();
await Bun.sleep(1000);
const idle=process.cpuUsage(cpu);
const passiveCpuUs=idle.user+idle.system;
expect(built).toEqual([]);
expect(timers).toBe(count ? 1 : 0);
const t2=Bun.nanoseconds();
state.planner.tick(state,due);
const wakeMs=(Bun.nanoseconds()-t2)/1e6;
let deliveryMs, delivered=0;
if(process.env.WAITS==="1"){
  const queued=()=>state.log.automationStore(db=>db.query("SELECT count(*) AS n FROM automation_wakes WHERE at<=?").get(due).n);
  for(let i=0;i<5 && queued()>0;i++) state.planner.tick(state,due);
  for(let i=0;i<100;i++){
    await new Promise(done=>setImmediate(done));
    delivered=state.log.automationStore(db=>db.query("SELECT count(*) AS n FROM events WHERE type='luna_notice'").get().n);
    if(delivered>=100)break;
  }
  deliveryMs=(Bun.nanoseconds()-t2)/1e6;
}else if(process.env.WAITS==="0"){
  // Один чат получает по одному напоминанию за tick. Первый уже запущен выше.
  await state.planner.settled();
  for(let i=1;i<count && received.length<count;i++){
    state.planner.tick(state,due);
    await state.planner.settled();
  }
  deliveryMs=(Bun.nanoseconds()-t2)/1e6;
  delivered=received.length;
}
const peakRssKiB=process.resourceUsage().maxRSS;
expect(delivered).toBe(count);
expect(built).toEqual([]);
if(process.env.WAITS==="0"){
  expect(received.sort()).toEqual(expected.sort());
  // list() возвращает только 25 последних запусков. Сверяем все 100 после замера RSS.
  const db=new Database(root.env.LUNA_DB,{readonly:true});
  try{
    const runs=db.query("SELECT count(*) AS total, count(DISTINCT taskId) FILTER (WHERE status='ok') AS ok FROM planner_runs").get();
    expect(runs).toEqual({total:count,ok:count});
  }finally{db.close();}
}
console.log("BENCH "+JSON.stringify({fetchAttempts,openMs,timers,idle100TicksMs,passiveCpuUs,wakeMs,deliveryMs,delivered,peakRssKiB,diskBytes:size(root.tmp)}));
}finally{unsubscribe?.();state.planner.stop();jest.useRealTimers();await shutdown(app);cleanup(root.tmp);globalThis.fetch=original;expect(fetchAttempts).toBe(0);}
},90000);
`;
// --latency [--series] измеряет серверные вызовы без сокета и UI.
if (import.meta.main) {
  // У Windows runner TEMP и рабочее дерево могут находиться на разных дисках.
  const parent = process.platform === "win32" ? process.env.RUNNER_TEMP || tmpdir() : tmpdir();
  const temp = mkdtempSync(join(parent, "luna-automations-"));
  const latency = process.argv.includes("--latency");
  const extended = process.argv.includes("--acceptance");
  const times = extended ? 6 : process.argv.includes("--series") ? 3 : 1;
  const results = new Map<string, { base: number[]; candidate: number[] }>();
  try {
    const versions: Version[] = ["base", "candidate"];
    for (const which of versions) {
      const dir = join(temp, which);
      await prepare(temp, dir, which === "base");
      if (latency || extended) {
        mkdirSync(join(dir, "scripts/ci"), { recursive: true });
        for (const name of ["automation-bench.ts", "automation-bench.test.ts"])
          copyFileSync(join(import.meta.dir, name), join(dir, "scripts/ci", name));
      }
      if (!latency || extended) writeFileSync(join(dir, "apps/luna/test/measure.test.ts"), fixture);
    }
    for (let series = 1; series <= times; series++) {
      const order = series % 2 ? versions : [...versions].reverse();
      const pair = extended ? await pairedLatency(temp, order) : undefined;
      for (const which of order) {
        const waitsList = which === "base" ? ["empty", "0"] : ["empty", "0", "1"];
        for (const waits of extended
          ? ["latency", ...waitsList]
          : latency
            ? ["latency"]
            : waitsList) {
          const timing = waits === "latency";
          const out =
            timing && pair ? pair.get(which) : await runFixture(temp, which, waits, extended);
          if (out === undefined) throw Error(`Нет парного замера: ${which}`);
          const lines = out.split("\n").filter((line) => line.startsWith("BENCH "));
          if (lines.length !== (timing ? (extended ? 6 : 3) : 1))
            throw Error(`Неполная серия: ${out}`);
          for (const line of lines) {
            if (extended && waits !== "1") {
              const row = JSON.parse(line.slice(6));
              const metric = timing ? row.p95Ms : { peakRssKiB: row.peakRssKiB };
              let scenario = waits === "empty" ? "empty" : "reminders";
              if (timing) {
                if (row.pooled) scenario = "pooled";
                else if (row.reopenCount !== undefined) scenario = `reopen${row.reopenCount}`;
                else scenario = `due${row.count}${row.journal ? "Journal" : ""}`;
              }
              for (const [key, value] of Object.entries(metric)) {
                if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
                  throw Error(`Invalid metric ${key}`);
                const name = `${scenario}.${key}`;
                const entry = results.get(name) ?? { base: [], candidate: [] };
                entry[which].push(value);
                results.set(name, entry);
              }
            }
            console.log(
              which,
              waits === "0" ? "reminders" : waits === "1" ? "workflows" : waits,
              series,
              line,
            );
          }
        }
      }
    }
    if (extended) {
      if (results.size !== 25) throw Error(`Неполные результаты ${results.size}`);
      const failed = [];
      for (const [name, { base, candidate }] of results) {
        const result = compareSeries(base, candidate);
        console.log("D9.4", name, JSON.stringify(result));
        if (result.blocked) failed.push(name);
      }
      if (failed.length) throw Error(`D9.4 — порог 15% превышен повторно: ${failed.join(", ")}`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
