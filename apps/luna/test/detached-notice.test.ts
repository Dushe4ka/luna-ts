import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runArgv, userConfigDir } from "@luna/core";
import { detachedNotices } from "../src/server/detached-notice.ts";
import { cleanup, makeEnv } from "./support/server.ts";

for (const platform of ["darwin", "win32"] as const) {
  test(`Уведомления сервера · ${platform}: только после выхода, параметры отдельно от команды`, async () => {
    const { tmp, env } = makeEnv();
    try {
      const dir = userConfigDir(env);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "desktop-server.json");
      const run = mock(async (..._args: Parameters<typeof runArgv>) => ({
        exitCode: 0,
        output: "",
        timedOut: false,
        aborted: false,
        truncated: false,
      }));
      const executable = platform === "win32" ? "C:\\Моя Luna\\resources\\luna\\luna.exe" : "";
      const notify = detachedNotices(env, "local", platform, run, executable);
      const body = (index: number) => {
        const options = run.mock.calls[index]?.[1];
        return platform === "win32" ? options?.input : options?.env.LUNA_NOTICE;
      };
      const info = {
        scheduled: "reminder",
        label: "Кофе",
        text: 'Пора "отдохнуть" & <текст> $x',
        status: "done",
      } as const;
      await notify(info);
      writeFileSync(file, JSON.stringify({ instance: "other" }));
      await notify(info);
      writeFileSync(
        file,
        JSON.stringify({ instance: createHash("sha256").update("local").digest("hex") }),
      );
      await notify({ ...info, silent: true });
      await notify({ ...info, status: "cancelled" });
      expect(run).not.toHaveBeenCalled();
      await notify(info);
      expect(run).toHaveBeenCalledTimes(1);
      const request = run.mock.calls[0];
      expect(request?.[0].join(" ")).not.toContain(info.text);
      expect(body(0)).toBe(info.text);
      if (platform === "win32") {
        expect(request?.[0]).toEqual(["C:\\Моя Luna\\resources\\LunaNotify.exe"]);
        expect(request?.[1].env.LUNA_NOTICE).toBeUndefined();
        const unbundled = detachedNotices(env, "local", platform, run, "D:\\tools\\luna.exe");
        await unbundled(info);
        expect(run).toHaveBeenCalledTimes(1);
      }
      await notify({ ...info, scheduled: "agent" });
      expect(body(1)).toBe("Готово · Кофе");
      const prefix = "я".repeat(239);
      await notify({ ...info, text: `${prefix}🪐` });
      expect(body(2)).toBe(prefix);
    } finally {
      cleanup(tmp);
    }
  });
}

test.skipIf(process.platform !== "darwin")(
  "macOS · osascript получает текст баннера без искажения Unicode",
  async () => {
    const { tmp, env } = makeEnv();
    try {
      const dir = userConfigDir(env);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "desktop-server.json"),
        JSON.stringify({ instance: createHash("sha256").update("local").digest("hex") }),
      );
      // Выполняем реальное чтение в macOS. Вместо показа баннера возвращаем его текст.
      const notify = detachedNotices(env, "local", "darwin", async (argv, options) => {
        const [command, flag, script] = argv;
        if (!command || !flag || !script) throw new Error("Нет команды уведомления");
        const probe = script.replace(/^display notification (.+) with title "Luna"$/m, "return $1");
        expect(probe).not.toContain("display notification");
        return runArgv([command, flag, probe], options);
      });
      const text = 'Пора выпить кофе! ☕️ 🪐 «Ёж» · café 日本語 & "$x"';
      const result = await notify({ scheduled: "reminder", label: "Кофе", text, status: "done" });
      expect(result?.exitCode).toBe(0);
      expect(result?.output.trimEnd()).toBe(text);
    } finally {
      cleanup(tmp);
    }
  },
);

test("macOS · Luna.app передаёт баннер от своего имени и не обходит отказ", async () => {
  const { tmp, env } = makeEnv();
  try {
    const dir = userConfigDir(env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "desktop-server.json"),
      JSON.stringify({ instance: createHash("sha256").update("local").digest("hex") }),
    );
    const run = mock(async (..._args: Parameters<typeof runArgv>) => ({
      exitCode: 1,
      output: "",
      timedOut: false,
      aborted: false,
      truncated: false,
    }));
    const app = "/Applications/Моя Luna.app/Contents";
    const notify = detachedNotices(env, "local", "darwin", run, `${app}/Resources/luna/luna`);
    const text = 'Пора выпить кофе! ☕️ «Ёж» 日本語 & "$x"';
    await notify({ scheduled: "reminder", label: "Кофе", text, status: "done" });
    expect(run).toHaveBeenCalledTimes(1);
    const request = run.mock.calls[0];
    expect(request?.[0]).toEqual([`${app}/MacOS/LunaNotify`]);
    expect(request?.[1].input).toBe(text);
    expect(request?.[1].env).toEqual({});
  } finally {
    cleanup(tmp);
  }
});
