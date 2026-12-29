import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// Только фиксированные локальные программы. Не передавать сюда IsolatedJob.
const clt = "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9";
const python = `${clt}/bin/python3.9`;
const jsc = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc";
const seatbelt = "/usr/bin/sandbox-exec";
const profile = `(version 1)
(deny default)
(allow process-exec (literal "${jsc}") (literal "/System/Volumes/Preboot/Cryptexes/OS${jsc}")
 (literal "${python}") (literal "${clt}/Resources/Python.app/Contents/MacOS/Python"))
(allow file-read* (subpath "/usr/lib") (subpath "/System/Library")
 (subpath "/System/Volumes/Preboot/Cryptexes") (subpath "${clt}")
 (literal "/usr/bin/sandbox-exec") (literal "/") (literal "/dev/null")
 (literal "/dev/random") (literal "/dev/urandom"))
(allow sysctl-read file-map-executable)
(allow file-read-metadata (literal "/Library") (literal "/Library/Developer")
 (literal "/Library/Developer/CommandLineTools") (literal "/Library/Developer/CommandLineTools/Library")
 (literal "/Library/Developer/CommandLineTools/Library/Frameworks")
 (subpath "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework")
 (subpath "/System") (literal "/usr"))`;

if (process.platform === "darwin") {
  test("macOS объясняет отсутствие гарантии памяти для обоих языков", async () => {
    for (const language of ["javascript", "python"] as const) {
      const cap = probeSandbox(language);
      expect(cap.available).toBeFalse();
      if (!cap.available) expect(cap.reason).toContain("128 МиБ");
      await expect(executeCode({ ...job, language }, signal)).rejects.toThrow("128 МиБ");
    }
  });
  if (![seatbelt, python, jsc].every((path) => existsSync(path))) {
    test.skip("macOS — нет локального комплекта Seatbelt, jsc и CLT Python 3.9", () => {});
  } else {
    const fixture = (args: string[], input: object, abort = signal, timeoutMs = 3500) =>
      runArgv(
        [
          "/bin/sh",
          "-c",
          'ulimit -t 2 && exec /usr/bin/env -i "$@"',
          "fixture",
          seatbelt,
          "-p",
          profile,
          ...args,
        ],
        {
          cwd: toAbsPath(tmpdir()),
          env: { LUNA_TEST_MARKER: "private" },
          input: `${JSON.stringify(input)}\n`,
          timeoutMs,
          maxBytes: 1048576,
          stderr: "separate",
          signal: abort,
        },
      );
    const py = (src: string) => [python, "-ISB", "-c", src];
    const js = (src: string) => [jsc, "-e", src];

    test("macOS, фиксированные программы под Seatbelt — обе суммы, закрытый файл и политика сети", async () => {
      const root = mkdtempSync(join(tmpdir(), "code-project-"));
      try {
        const path = join(root, "canary");
        writeFileSync(path, "private");
        const input = { ...job.input, path };
        const pythonResult = await fixture(
          py(`import ctypes
import json
import os
import resource
import sys

data = json.load(sys.stdin)
check = ctypes.CDLL(None).sandbox_check
for op in (b"network-outbound", b"network-inbound", b"process-fork"):
    assert check(os.getpid(), op, 0) == 1
assert not os.environ
assert resource.getrlimit(resource.RLIMIT_CPU) == (2, 2)
try:
    os.stat(data["path"])
except PermissionError:
    pass
else:
    raise AssertionError("metadata")
try:
    with open(data["path"], "rb"):
        raise AssertionError("read")
except PermissionError:
    print(json.dumps({"sum": data["a"] + data["b"]}))
`),
          input,
        );
        expect(pythonResult).toMatchObject({ exitCode: 0, stderrText: "", truncated: false });
        const jsResult = await fixture(
          js(`const input=JSON.parse(readline());
try {read(input.path)} catch {print(JSON.stringify({sum:input.a+input.b}))}`),
          input,
        );
        expect(jsResult.exitCode).toBe(0);
        expect([JSON.parse(jsResult.output).sum, JSON.parse(pythonResult.output).sum]).toEqual([
          5, 5,
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    test("macOS, проверка жёсткой границы памяти в локальном процессе", async () => {
      const result = await fixture(
        py(`import ctypes
import json
import resource

libc = ctypes.CDLL(None, use_errno=True)
errors = []
limit = 128 * 1024 ** 2
for kind in (resource.RLIMIT_AS, resource.RLIMIT_DATA):
    bounds = (ctypes.c_uint64 * 2)(limit, limit)
    if libc.setrlimit(kind, bounds) != 0:
        errors.append(ctypes.get_errno())
try:
    data = bytearray(144 * 1024 ** 2)
    for offset in range(0, len(data), 4096):
        data[offset] = 1
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
except MemoryError:
    peak = 0
print(json.dumps([errors, peak]))
`),
        {},
      );
      expect(result).toMatchObject({ exitCode: 0, stderrText: "" });
      const [errors, peak] = JSON.parse(result.output);
      if (errors.length === 2) {
        expect(peak).toBeGreaterThan(134217728);
        const allocation = await fixture(
          js("const a=new Uint8Array(144*1024*1024); a.fill(5); print(a.length)"),
          {},
        );
        expect(allocation.output.trim()).toBe("150994944");
      }
      for (const language of ["python", "javascript"] as const) {
        expect(probeSandbox(language).available).toBeFalse();
      }
    });
    test("macOS, системный лимит CPU завершает jsc до стенового тайм-аута", async () => {
      expect(await fixture(js("while(true){}"), {}, signal, 6500)).toMatchObject({
        signal: "SIGXCPU",
        timedOut: false,
      });
    }, 8000);
    test("macOS, остановка, срок, переполнение и ненулевой выход фиксированных программ", async () => {
      const controller = new AbortController();
      const running = fixture(js("while(true){}"), {}, controller.signal);
      const timer = setTimeout(() => controller.abort(), 150);
      try {
        expect(await running).toMatchObject({ aborted: true, exitCode: null, signal: "SIGKILL" });
      } finally {
        clearTimeout(timer);
      }
      expect(await fixture(py("import time; time.sleep(3)"), {}, signal, 250)).toMatchObject({
        timedOut: true,
        signal: "SIGKILL",
      });
      expect((await fixture(js('print("x".repeat(1100000))'), {})).truncated).toBeTrue();
      expect((await fixture(py("raise SystemExit(7)"), {})).exitCode).toBe(7);
    });
  }
}
