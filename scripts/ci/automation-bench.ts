/** Сравнение в двух отдельных процессах. Нужны только локальный тег и установленные зависимости. */
import { execFileSync } from "node:child_process";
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

const root = resolve(import.meta.dir, "../..");
const temp = mkdtempSync(join(tmpdir(), "luna-automations-"));
const baseline = "desktop-v0.1.18";
function prepare(dir: string, base: boolean) {
  mkdirSync(dir, { recursive: true });
  const paths = ["apps/luna", "packages", "package.json", "tsconfig.json"];
  if (base) {
    const archive = join(temp, "base.tar");
    execFileSync("git", ["archive", "--format=tar", "-o", archive, baseline, ...paths], {
      cwd: root,
    });
    execFileSync("tar", ["-xf", archive, "-C", dir]);
  } else {
    const files = execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...paths],
      { cwd: root, maxBuffer: 16 * 1024 * 1024 },
    )
      .toString()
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
try {
  for (const which of ["base", "candidate"]) {
    const dir = join(temp, which);
    prepare(dir, which === "base");
    const test = join(dir, "apps/luna/test/measure.test.ts");
    writeFileSync(test, fixture);
    for (const waits of which === "base" ? ["empty", "0"] : ["empty", "0", "1"]) {
      const times = process.argv.includes("--series") ? 3 : 1;
      for (let series = 1; series <= times; series++) {
        const out = execFileSync(process.execPath, ["test", test], {
          cwd: dir,
          encoding: "utf8",
          env: {
            WAITS: waits,
            HOME: dir,
            PATH: process.env.PATH,
            CANDIDATE: which === "base" ? "0" : "1",
          },
        });
        console.log(
          which,
          waits === "empty" ? "empty" : waits === "1" ? "workflows" : "reminders",
          series,
          out.trim(),
        );
      }
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
