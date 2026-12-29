import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  APP_ORIGIN,
  appAssetPath,
  CORS_METHODS,
  corsFor,
  cspFor,
  isTrustedSender,
  navigationAction,
  resolveAppFile,
  secureWebPreferences,
  withCsp,
} from "../src/main/window.ts";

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
  test("офлайн-воркеры renderer разрешены только со своего origin", () => {
    // Если worker-src отсутствует, CSP выбирает первую заданную резервную директиву.
    for (const csp of [cspFor(null), cspFor("http://127.0.0.1:51234")]) {
      const directives = csp.split("; ");
      const policy = ["worker-src", "child-src", "script-src", "default-src"]
        .map((name) => directives.find((rule) => rule.split(" ")[0] === name))
        .find((rule) => rule !== undefined);
      expect(policy?.split(" ").slice(1)).toEqual(["'self'"]);
    }
  });
  test("CSP разрешает локальные blob-превью вложений", () => {
    const csp = cspFor("http://127.0.0.1:51234");
    expect(csp).toContain("img-src 'self' data: blob:;");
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
  test("переходы окна: свой origin — можно, http(s)/mailto — наружу, прочее — нельзя", () => {
    const app = "app://bundle";
    expect(navigationAction("app://bundle/index.html", app)).toBe("allow");
    expect(navigationAction("app://other/index.html", app)).toBe("deny");
    expect(navigationAction("https://example.com", app)).toBe("external");
    expect(navigationAction("http://127.0.0.1:4321/x", app)).toBe("external");
    expect(navigationAction("mailto:a@b.c", app)).toBe("external");
    expect(navigationAction("file:///app/index.html", app)).toBe("deny");
    expect(navigationAction("file:///Users/me/drop.txt", app)).toBe("deny");
    expect(navigationAction("data:text/html,<b>x</b>", app)).toBe("deny");
    expect(navigationAction("javascript:alert(1)", app)).toBe("deny");
    expect(navigationAction("не адрес", app)).toBe("deny");
    // dev: origin окна — dev-сервер Vite
    const dev = "http://localhost:5173";
    expect(navigationAction("http://localhost:5173/x", dev)).toBe("allow");
    expect(navigationAction("http://localhost:5174/x", dev)).toBe("external");
    expect(navigationAction("app://bundle/index.html", dev)).toBe("deny");
  });
});

describe("протокол app://", () => {
  // resolve: на Windows путь получает букву диска, как в appAssetPath
  const dir = resolve("/opt", "Luna", "renderer");
  test("корень и файлы из каталога сборки", () => {
    expect(APP_ORIGIN).toBe("app://bundle");
    expect(appAssetPath(dir, "app://bundle/")).toBe(join(dir, "index.html"));
    expect(appAssetPath(dir, "app://bundle/index.html")).toBe(join(dir, "index.html"));
    expect(appAssetPath(dir, "app://bundle/assets/index-abc.js?x=1#y")).toBe(
      join(dir, "assets", "index-abc.js"),
    );
    expect(appAssetPath(dir, "app://bundle/fonts/%D0%A8%D1%80%D0%B8%D1%84%D1%82.woff2")).toBe(
      join(dir, "fonts", "Шрифт.woff2"),
    );
  });
  test("выход за каталог и чужой хост отклоняются", () => {
    // буквальные `..`/`%2e%2e` сворачивает парсер URL: результат остаётся внутри каталога
    expect(appAssetPath(dir, "app://bundle/../secret")).toBe(join(dir, "secret"));
    expect(appAssetPath(dir, "app://bundle/%2e%2e/%2e%2e/etc/passwd")).toBe(
      join(dir, "etc", "passwd"),
    );
    expect(appAssetPath(dir, "app://bundle/assets/..%2f..%2f..%2fetc%2fpasswd")).toBeNull();
    expect(appAssetPath(dir, "app://bundle/assets/..%5c..%5csecret")).toBeNull();
    expect(appAssetPath(dir, "app://bundle/a%00.js")).toBeNull();
    expect(appAssetPath(dir, "app://other/index.html")).toBeNull();
    expect(appAssetPath(dir, "https://bundle/index.html")).toBeNull();
    expect(appAssetPath(dir, "app://bundle/%E0%A4%A")).toBeNull();
    expect(appAssetPath(dir, "не url")).toBeNull();
  });
});

describe("заголовок CSP", () => {
  test("старый CSP в любом регистре убирается, ставится наш", () => {
    const headers = withCsp(
      {
        "content-security-policy": ["default-src *"],
        "Content-Security-Policy-Report-Only": ["x"],
        "CONTENT-SECURITY-POLICY": ["y"],
        "Content-Type": ["text/html"],
      },
      "default-src 'self'",
    );
    expect(headers).toEqual({
      "Content-Security-Policy-Report-Only": ["x"],
      "Content-Type": ["text/html"],
      "Content-Security-Policy": ["default-src 'self'"],
    });
    expect(withCsp(undefined, "a")).toEqual({ "Content-Security-Policy": ["a"] });
  });
});

describe("CORS ответов сервера для окна", () => {
  test("ответ получает разрешение только для origin окна", () => {
    const r = corsFor(
      "GET",
      { "content-type": ["application/json"], "access-control-allow-origin": ["*"] },
      "app://bundle",
    );
    expect(r.statusLine).toBeUndefined();
    expect(r.responseHeaders).toEqual({
      "content-type": ["application/json"],
      "Access-Control-Allow-Origin": ["app://bundle"],
      "Access-Control-Allow-Headers": ["Authorization, Content-Type"],
      "Access-Control-Expose-Headers": ["Content-Range"],
      "Access-Control-Allow-Methods": ["GET, POST, PUT, PATCH, DELETE"],
      "Access-Control-Max-Age": ["600"],
      Vary: ["Origin"],
    });
  });
  test("для ответа 206 окно видит Content-Range, сервер не может открыть другие заголовки", () => {
    const { responseHeaders } = corsFor(
      "GET",
      {
        "Content-Range": ["bytes 10-24/100"],
        "access-control-expose-headers": ["*"],
        "Access-Control-Allow-Origin": ["*"],
      },
      APP_ORIGIN,
    );
    expect(responseHeaders["Content-Range"]).toEqual(["bytes 10-24/100"]);
    expect(responseHeaders["Access-Control-Expose-Headers"]).toEqual(["Content-Range"]);
    expect(responseHeaders["access-control-expose-headers"]).toBeUndefined();
    expect(responseHeaders["Access-Control-Allow-Origin"]).toEqual([APP_ORIGIN]);
  });
  test("окно видит подтверждение доступа к черновику в ответе POST", () => {
    const { responseHeaders } = corsFor(
      "POST",
      { "x-luna-draft-access": ["full"], "access-control-expose-headers": ["*"] },
      APP_ORIGIN,
    );
    expect(responseHeaders["x-luna-draft-access"]).toEqual(["full"]);
    expect(responseHeaders["Access-Control-Expose-Headers"]).toEqual([
      "Content-Range, X-Luna-Draft-Access",
    ]);
    expect(responseHeaders["access-control-expose-headers"]).toBeUndefined();
  });
  test("preflight OPTIONS (сервер ответил 401 без токена) — 204", () => {
    const r = corsFor("OPTIONS", { "Content-Type": ["application/json"] }, "app://bundle");
    expect(r.statusLine).toBe("HTTP/1.1 204 No Content");
    expect(r.responseHeaders["Access-Control-Allow-Origin"]).toEqual(["app://bundle"]);
  });
  test("разрешены все HTTP-методы, которыми ходит LunaClient", () => {
    // методы — строковые литералы в исходниках клиента (`this.json("PUT", …)` и т. п.)
    const dir = join(import.meta.dir, "../../../packages/client/src");
    const used = new Set<string>();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".ts")) continue;
      const text = readFileSync(join(dir, name), "utf8");
      for (const m of text.matchAll(/["'](GET|HEAD|POST|PUT|PATCH|DELETE)["']/g)) {
        if (m[1] !== undefined) used.add(m[1]);
      }
    }
    expect(used.has("PUT")).toBe(true);
    const allowed = corsFor("GET", {}, "app://bundle").responseHeaders[
      "Access-Control-Allow-Methods"
    ];
    const list = String(allowed).split(/,\s*/);
    for (const method of used) expect(list).toContain(method);
    expect(list).toEqual([...CORS_METHODS]);
  });
});

describe("доверенный отправитель IPC", () => {
  test("только главный кадр окна со своего origin", () => {
    const app = "app://bundle";
    expect(isTrustedSender({ url: "app://bundle/index.html", isMainFrame: true }, app)).toBe(true);
    expect(isTrustedSender({ url: "app://bundle/", isMainFrame: false }, app)).toBe(false);
    expect(isTrustedSender({ url: "app://other/index.html", isMainFrame: true }, app)).toBe(false);
    expect(isTrustedSender({ url: "https://evil.example/", isMainFrame: true }, app)).toBe(false);
    expect(isTrustedSender({ url: "file:///x/index.html", isMainFrame: true }, app)).toBe(false);
    expect(isTrustedSender({ url: "about:blank", isMainFrame: true }, app)).toBe(false);
    expect(isTrustedSender({ url: "не url", isMainFrame: true }, app)).toBe(false);
    expect(isTrustedSender(null, app)).toBe(false);
    expect(isTrustedSender(undefined, app)).toBe(false);
    const dev = "http://localhost:5173";
    expect(isTrustedSender({ url: "http://localhost:5173/", isMainFrame: true }, dev)).toBe(true);
    expect(isTrustedSender({ url: "http://localhost:5174/", isMainFrame: true }, dev)).toBe(false);
  });
});

describe("файл для app:// на диске", () => {
  test("realpath внутри каталога и обычный файл, иначе null", async () => {
    // .native раскрывает короткие имена Windows (RUNNER~1), как async realpath
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-app-")));
    try {
      const dir = join(tmp, "renderer");
      mkdirSync(join(dir, "assets"), { recursive: true });
      writeFileSync(join(dir, "index.html"), "<!doctype html>");
      writeFileSync(join(dir, "assets", "a.js"), "");
      writeFileSync(join(tmp, "secret.txt"), "x");
      symlinkSync(join(tmp, "secret.txt"), join(dir, "assets", "out.js"));
      symlinkSync(join(dir, "assets", "a.js"), join(dir, "in.js"));
      expect(await resolveAppFile(dir, "app://bundle/")).toBe(join(dir, "index.html"));
      expect(await resolveAppFile(dir, "app://bundle/assets/a.js")).toBe(
        join(dir, "assets", "a.js"),
      );
      expect(await resolveAppFile(dir, "app://bundle/in.js")).toBe(join(dir, "assets", "a.js"));
      expect(await resolveAppFile(dir, "app://bundle/assets/out.js")).toBeNull();
      expect(await resolveAppFile(dir, "app://bundle/assets")).toBeNull();
      expect(await resolveAppFile(dir, "app://bundle/missing.js")).toBeNull();
      expect(await resolveAppFile(dir, "app://bundle/..%2fsecret.txt")).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
