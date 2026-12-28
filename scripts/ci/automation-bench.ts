/** Сравнение в двух отдельных процессах. Нужны только локальный тег и установленные зависимости. */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

async function run(cwd: string, argv: string[], home: string, env: Record<string, string> = {}) {
  const result = await runArgv(argv, {
    cwd: toAbsPath(cwd),
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_STATE_HOME: join(home, "state"),
      LUNA_DB: join(home, "luna.db"),
      ...env,
    },
    timeoutMs: 120000,
    stderr: "separate",
    maxOutput: 16 * 1024 * 1024,
  });
  if (result.exitCode !== 0 || result.truncated || result.timedOut)
    throw Error(`${result.stderrText} ${result.output}`);
  return result.output;
}
const baseline = "desktop-v0.1.18";
async function prepare(temp: string, dir: string, base: boolean) {
  mkdirSync(dir, { recursive: true });
  const paths = ["apps/luna", "packages", "package.json", "tsconfig.json"];
  if (base) {
    const archive = join(temp, "base.tar");
    await run(root, ["git", "archive", "--format=tar", "-o", archive, baseline, ...paths], temp);
    await run(root, ["tar", "-xf", archive, "-C", dir], temp);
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
    for (const name of readdirSync(src))
      if (!name.startsWith(".") && name !== "@luna")
        symlinkSync(join(src, name), join(dest, name), "junction");
    for (const name of readdirSync(join(dir, "packages")))
      symlinkSync(join(dir, "packages", name), join(dest, "@luna", name), "junction");
  }
}
const fixture = `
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
const start=performance.now();
const app=makeApp({...root.env,LUNA_PLUGIN_MODE:"local",LUNA_AUTOMATIONS_V1:process.env.CANDIDATE},{built});
const openMs=performance.now()-start;
const {state}=app;
const now=Date.now();
const due=now+3600000;
const id="b";
state.log.create(toAbsPath(canonicalPath(root.tmp)),{id});
jest.useFakeTimers({now});
try{
const count=process.env.WAITS==="empty"?0:100;
for(let i=0;i<count;i++){
if(process.env.WAITS==="1"){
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
  continue;
}
state.log.planner().create({id:"t"+i,sessionId:id,title:"Замер",text:"тест",kind:"reminder",delivery:"local",notify:false,access:"read",profile:"default",project:"test",rule:{type:"once",...scheduleLocal(due,"UTC",true),atMs:due},zone:"UTC",miss:"once",state:"active",revision:1,nextAt:due,running:false});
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
let deliveryMs, delivered;
if(process.env.WAITS==="1"){
  const queued=()=>state.log.automationStore(db=>db.query("SELECT count(*) AS n FROM automation_wakes WHERE at<=?").get(due).n);
  for(let i=0;i<5 && queued()>0;i++) state.planner.tick(state,due);
  for(let i=0;i<100;i++){
    await new Promise(done=>setImmediate(done));
    delivered=state.log.automationStore(db=>db.query("SELECT count(*) AS n FROM events WHERE type='luna_notice'").get().n);
    if(delivered>=100)break;
  }
  deliveryMs=(Bun.nanoseconds()-t2)/1e6;
  expect(delivered).toBe(100);
  expect(built).toEqual([]);
}
console.log("BENCH "+JSON.stringify({openMs,timers,idle100TicksMs,passiveCpuUs,wakeMs,deliveryMs,delivered,peakRssKiB:process.resourceUsage().maxRSS,diskBytes:size(root.tmp)}));
}finally{state.planner.stop();jest.useRealTimers();await shutdown(app);cleanup(root.tmp);}
});
`;
// --latency [--series] измеряет серверные вызовы без сокета и UI.
if (import.meta.main) {
  const temp = mkdtempSync(join(tmpdir(), "luna-automations-"));
  const latency = process.argv.includes("--latency");
  const times = process.argv.includes("--series") ? 3 : 1;
  try {
    const versions = ["base", "candidate"];
    for (const which of versions) {
      const dir = join(temp, which);
      await prepare(temp, dir, which === "base");
      if (latency) {
        mkdirSync(join(dir, "scripts/ci"), { recursive: true });
        for (const name of ["automation-bench.ts", "automation-bench.test.ts"])
          copyFileSync(join(import.meta.dir, name), join(dir, "scripts/ci", name));
      } else writeFileSync(join(dir, "apps/luna/test/measure.test.ts"), fixture);
    }
    for (let series = 1; series <= times; series++) {
      for (const which of series % 2 ? versions : [...versions].reverse()) {
        const dir = join(temp, which);
        const test = join(
          dir,
          latency ? "scripts/ci/automation-bench.test.ts" : "apps/luna/test/measure.test.ts",
        );
        for (const waits of latency
          ? ["latency"]
          : which === "base"
            ? ["empty", "0"]
            : ["empty", "0", "1"]) {
          const home = mkdtempSync(join(temp, "home-"));
          const out = await run(dir, [process.execPath, "test", test], home, {
            WAITS: waits,
            CANDIDATE: which === "base" ? "0" : "1",
            LUNA_BENCH_LATENCY: latency ? "1" : "0",
          });
          const lines = out.split("\n").filter((line) => line.startsWith("BENCH "));
          if (lines.length !== (latency ? 3 : 1)) throw Error(`Неполная серия: ${out}`);
          for (const line of lines)
            console.log(
              which,
              waits === "0" ? "reminders" : waits === "1" ? "workflows" : waits,
              series,
              line,
            );
        }
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
