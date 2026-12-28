import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { runArgv, toAbsPath } from "@luna/core";
import {
  createSandbox,
  type Language,
  type SandboxHost,
} from "../../../packages/core/src/platform/automation-sandbox.ts";
import { executeCode, probeSandbox } from "../src/server/automation/code.ts";

const job = {
  language: "javascript" as const,
  code: "return input.a + input.b",
  input: { a: 2, b: 3 },
};
const signal = new AbortController().signal;
test("нет сертифицированной поставки — обе среды заблокированы до запуска", async () => {
  for (const language of ["javascript", "python"] as const) {
    expect(probeSandbox(language).available).toBeFalse();
    await expect(executeCode({ ...job, language }, signal)).rejects.toThrow("изоляц");
  }
  let started = false;
  const sandbox = createSandbox({
    verify: () => null,
    async run() {
      started = true;
      return "{}";
    },
  });
  await expect(sandbox.executeCode(job, signal)).rejects.toThrow();
  expect(started).toBeFalse();
});

const proof = (language: Language) => ({
  language,
  platform: process.platform,
  arch: process.arch,
  revision: "fixture",
  isolated: true as const,
});
test("подменённый транспорт: повторная проверка, отмена и точная передача JSON", async () => {
  let allowed = true;
  let children = 0;
  const host: SandboxHost = {
    verify: (lang) => (allowed ? proof(lang) : null),
    async run(_proof, request, abort) {
      children++;
      try {
        const { input, code } = JSON.parse(request);
        if (code === "wait")
          await new Promise((_, reject) =>
            abort.addEventListener("abort", () => reject(Error("private")), { once: true }),
          );
        return JSON.stringify({ sum: input.a + input.b });
      } finally {
        children--;
      }
    },
  };
  const sandbox = createSandbox(host);
  expect(sandbox.probeSandbox("python").available).toBeTrue();
  allowed = false;
  await expect(sandbox.executeCode(job, signal)).rejects.toThrow("изоляц");
  allowed = true;
  const controller = new AbortController();
  const waiting = sandbox.executeCode({ ...job, code: "wait" }, controller.signal);
  expect(children).toBe(1);
  controller.abort();
  await expect(waiting).rejects.toThrow("отмен");
  await expect(sandbox.executeCode(job, controller.signal)).rejects.toThrow("отмен");
  expect(children).toBe(0);
  expect(await sandbox.executeCode(job, signal)).toEqual({ sum: 5 });
  expect(
    await sandbox.executeCode(
      { ...job, language: "python", code: "input['a'] + input['b']" },
      signal,
    ),
  ).toEqual({ sum: 5 });
});
test("ошибки, неверный язык, ссылки, лишние параметры и превышение лимитов", async () => {
  let calls = 0;
  const sandbox = createSandbox({
    verify: proof,
    async run(_, request) {
      calls++;
      return JSON.parse(request).code;
    },
  });
  for (const bad of [
    { ...job, env: { HOME: "x" } },
    { ...job, code: "z".repeat(262145) },
    { ...job, input: { kind: "file", ref: "f", version: 1 } },
  ]) {
    await expect(sandbox.executeCode(bad, signal)).rejects.toThrow();
  }
  expect(calls).toBe(0);
  for (const code of ["private", '{"kind":"recipient","ref":"user"}', '{"__proto__":1}']) {
    await expect(sandbox.executeCode({ ...job, code }, signal)).rejects.toThrow("результат");
  }
  await expect(
    createSandbox({
      verify: proof,
      async run() {
        return `${" ".repeat(1048577)}1`;
      },
    }).executeCode(job, signal),
  ).rejects.toThrow("результат");
  await expect(
    createSandbox({
      verify: () => proof("python"),
      async run() {
        return "1";
      },
    }).executeCode(job, signal),
  ).rejects.toThrow("изоляц");
});
test("транспорт останавливает локальную фикстуру при превышении лимита байтов", async () => {
  const r = await runArgv(
    [process.execPath, "-e", 'process.stdout.write("я".repeat(80));setTimeout(()=>{},5000)'],
    { cwd: toAbsPath(tmpdir()), timeoutMs: 2000, env: {}, maxBytes: 100 },
  );
  expect(r.truncated).toBeTrue();
  expect(r.timedOut).toBeFalse();
  expect(r.exitCode).not.toBe(0);
});
