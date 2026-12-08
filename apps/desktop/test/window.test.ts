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
  test("прод-CSP не содержит чужих http(s) origin", () => {
    const csp = cspFor("http://127.0.0.1:51234");
    const origins = csp.match(/https?:\/\/[^\s;]+/g) ?? [];
    expect(origins).toEqual(["http://127.0.0.1:51234"]);
    expect(csp).toContain("script-src 'self';");
    expect(cspFor(null)).not.toMatch(/https?:|ws:/);
  });
  test("dev-CSP добавляет dev-origin, ws и unsafe-inline только в dev", () => {
    const csp = cspFor(null, { origin: "http://localhost:5173" });
    expect(csp).toContain("script-src 'self' http://localhost:5173 'unsafe-inline';");
    expect(csp).toContain("connect-src 'self' http://localhost:5173 ws://localhost:5173;");
    expect(cspFor(null).split("; ")[1]).toBe("script-src 'self'");
  });
  test("внешние ссылки", () => {
    expect(isExternalUrl("https://example.com")).toBe(true);
    expect(isExternalUrl("mailto:a@b.c")).toBe(true);
    expect(isExternalUrl("file:///app/index.html")).toBe(false);
    expect(isExternalUrl("http://localhost:5173/x", "http://localhost:5173")).toBe(false);
    expect(isExternalUrl("http://localhost:5174/x", "http://localhost:5173")).toBe(true);
  });
});
