import { expect, test } from "bun:test";
import { FALLBACK_COMMANDS } from "@luna/react";
import { type CommandEnv, dispatch, listCommands, needsAgent } from "../src/commands/index.ts";
import { cleanup, makeEnv } from "./support/server.ts";

test("/doctor проверяет установку без модели, путей профиля и ключей в чате", async () => {
  const { tmp, env } = makeEnv();
  try {
    const ctx = {
      workdir: tmp,
      env: { ...env, DEEPSEEK_API_KEY: "private-fake-key" },
    } as unknown as CommandEnv;
    const cmd = listCommands(new Map()).find((c) => c.name === "/doctor");
    if (!cmd) throw new Error("Нет команды doctor");
    expect(cmd.kind).toBe("read");
    expect(FALLBACK_COMMANDS).toContainEqual(cmd);
    expect(needsAgent("/doctor")).toBe(false);
    const report = await dispatch(ctx, "/doctor");
    expect(report.prompt).toBeNull();
    expect(report.text).toContain("Git");
    expect(report.text).toContain("Без интернета");
    expect(report.text).not.toContain("private-fake-key");
    expect(report.text).not.toContain(tmp);
    expect((await dispatch(ctx, "/doctor set")).text).toContain("без аргументов");
  } finally {
    cleanup(tmp);
  }
});
