/** Реальные кадры и клавиатура мастера OpenTUI, без системного терминала. */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { setupTelegram } from "../src/cli/channels.ts";
import { type Page, translate } from "../src/cli/wizard.ts";
import { WizardPage } from "../src/tui/setup.tsx";
import { buildTuiTheme } from "../src/tui/theme.ts";
import { loadThemes } from "../src/ui/themes/index.ts";

const home = mkdtempSync(join(tmpdir(), "luna-wizard-"));
const env = { HOME: home, XDG_CONFIG_HOME: home, NO_MOTION: "1" };
const themes = loadThemes(env).themes;
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function render(
  page: Page,
  size: { width: number; height: number },
  theme = themes[0],
  t = translate(env),
) {
  if (!theme) throw new Error("missing theme");
  const answers: (string | null)[] = [];
  const screen = await testRender(
    <WizardPage
      color={buildTuiTheme(theme).color}
      page={page}
      t={t}
      interrupt={() => answers.push("cancel")}
      submit={(v) => answers.push(v)}
    />,
    size,
  );
  const press = async (fn: () => void | Promise<void>) => {
    await act(async () => {
      await fn();
    });
    await screen.renderOnce();
  };
  await screen.renderOnce();
  return {
    frame: () => screen.captureCharFrame(),
    input: screen.mockInput,
    close: () => act(() => screen.renderer.destroy()),
    press,
    answers,
  };
}

test("Telegram · 60×24, оба объёма доступа видны до подтверждения, Enter на отмене не привязывает", async () => {
  for (const language of ["ru", "en"]) {
    const t = translate(env, language);
    const methods: string[] = [];
    const client = new LunaClient({
      baseUrl: "http://127.0.0.1:3210",
      token: "t",
      fetch: async (_url, init) => {
        methods.push(String(init.method));
        return Response.json({
          state: "confirm",
          bot: "DemoBot",
          account: "@owner · 84",
          projects: [],
        });
      },
    });
    try {
      const result = await setupTelegram(
        client,
        async (page) => {
          const { frame, input, press, answers, close } = await render(
            page,
            { width: 60, height: 24 },
            themes.find((theme) => theme.dark === (language === "ru")),
            t,
          );
          try {
            const text = frame();
            for (const part of [
              "@owner · 84",
              t("› Отмена", "› Cancel"),
              t("Все проекты и чаты", "All projects and chats"),
              t("Выбранные проекты", "Selected projects"),
              t("будущие", "future"),
              t("Личное", "Personal"),
              t("по запросу", "on request"),
              "/access",
              t("без подтверждения", "without confirmation"),
              "Esc",
            ])
              expect(text).toContain(part);
            await press(() => input.pressEnter());
            expect(answers).toEqual(["cancel"]);
            return answers[0] ?? null;
          } finally {
            close();
          }
        },
        t,
      );
      expect(result).toBeNull();
      expect(methods).toEqual(["GET"]);
    } finally {
      await client.close();
    }
  }
});

test("список в 80×24 и узком SSH: видимый фокус, табуляция, поиск, ручной ID", async () => {
  for (const theme of themes) {
    const { frame, input, close, press, answers } = await render(
      {
        title: "Из каталога",
        input: "model",
        focus: "id-16",
        hint: "Поиск или ручной ID.",
        rows: Array.from({ length: 20 }, (_, i) => [`id-${i}`, `Модель id-${i}`]),
      },
      theme.dark ? { width: 80, height: 24 } : { width: 36, height: 12 },
      theme,
    );
    try {
      expect(frame()).toContain("› Модель id-16");
      expect(frame()).toContain("Esc");
      await press(() => input.pressTab());
      expect(frame()).toContain("› Модель id-17");
      await press(() => input.pressArrow("up"));
      expect(frame()).toContain("› Модель id-16");
      await press(() => input.pasteBracketedText("local-abc"));
      expect(frame()).toContain("Ввести ID");
      await press(() => input.pressEnter());
      expect(answers).toEqual(["local-abc"]);
    } finally {
      close();
    }
  }
});

test("скрытый ввод: секрет не попадает в кадр, Esc и Ctrl+C не подтверждают", async () => {
  for (const key of ["escape", "ctrl", "return"]) {
    const { frame, input, close, press, answers } = await render(
      { title: "Ключ API", input: "secret", hint: "Скрытый ввод" },
      { width: 80, height: 24 },
    );
    try {
      await press(() => input.pasteBracketedText("dummy-secret"));
      expect(frame()).not.toContain("dummy");
      expect(frame()).toContain("•••");
      if (key === "escape")
        await press(async () => {
          input.pressEscape();
          await Bun.sleep(55);
        });
      else if (key === "ctrl") await press(() => input.pressCtrlC());
      else await press(() => input.pressEnter());
      expect(answers).toEqual([
        key === "escape" ? null : key === "ctrl" ? "cancel" : "dummy-secret",
      ]);
    } finally {
      close();
    }
  }
});
