import { describe, expect, test } from "bun:test";
import { cspFor, isExternalUrl, secureWebPreferences } from "../src/main/window.ts";

describe("окно", () => {
  test("безопасные webPreferences", () => {
    const p = secureWebPreferences("/x/preload.js");
    expect(p).toMatchObject({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      preload: "/x/preload.js",
    });
  });
  test("CSP пускает соединения только к своему серверу", () => {
    const csp = cspFor("http://127.0.0.1:51234");
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:51234");
    expect(csp).not.toContain("https:");
    expect(csp).toContain("object-src 'none'");
    expect(cspFor(null)).toContain("connect-src 'self';");
  });
  test("внешние ссылки", () => {
    expect(isExternalUrl("https://example.com")).toBe(true);
    expect(isExternalUrl("mailto:a@b.c")).toBe(true);
    expect(isExternalUrl("file:///app/index.html")).toBe(false);
  });
});
