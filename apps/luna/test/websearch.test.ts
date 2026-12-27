import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LocalSandbox, newToolState, type ToolContext, Workspace } from "@luna/core";
import {
  BACKENDS,
  type Backend,
  makeWebSearch,
  searchWeb,
  stripHtml,
} from "../src/extensions/websearch.ts";

const DDG_HTML = readFileSync(join(import.meta.dir, "fixtures", "ddg.html"), "utf8");

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** Поддельный `fetch`: записывает запросы и отвечает `reply(url)`. */
function fakeFetch(reply: (url: string, n: number) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(String(input instanceof Request ? input.url : input), init);
    seen.push({
      url: req.url,
      method: req.method,
      headers: new Headers(req.headers),
      body: req.body === null ? "" : await req.text(),
    });
    return reply(req.url, seen.length);
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html" } });

const TAVILY_HIT = { title: "LangChain 1.4", url: "https://x.test/a", content: "notes" };

describe("searchWeb (PY test_websearch)", () => {
  test("uses Tavily when its key is set", async () => {
    const { fetch, seen } = fakeFetch(() => json({ results: [TAVILY_HIT] }));
    const out = await searchWeb("python 3.13 release notes", 5, {
      env: { TAVILY_API_KEY: " tvly-test " },
      fetch,
    });
    expect(out).toBe(
      "Results for 'python 3.13 release notes' (via tavily):\n" +
        "- LangChain 1.4 — https://x.test/a\n  notes",
    );
    expect(seen).toHaveLength(1);
    const [req] = seen;
    expect(req?.url).toBe("https://api.tavily.com/search");
    expect(req?.method).toBe("POST");
    expect(req?.headers.get("authorization")).toBe("Bearer tvly-test");
    expect(JSON.parse(req?.body ?? "")).toEqual({
      query: "python 3.13 release notes",
      max_results: 5,
    });
  });

  test("falls back to Brave when there is no Tavily key", async () => {
    const hit = { title: "Hi", url: "https://x.test/b", description: "d" };
    const { fetch, seen } = fakeFetch(() => json({ web: { results: [hit] } }));
    const out = await searchWeb("hi there", 3, { env: { BRAVE_API_KEY: "brave-test" }, fetch });
    expect(out).toBe("Results for 'hi there' (via brave):\n- Hi — https://x.test/b\n  d");
    const url = new URL(seen[0]?.url ?? "");
    expect(url.origin + url.pathname).toBe("https://api.search.brave.com/res/v1/web/search");
    expect(url.searchParams.get("q")).toBe("hi there");
    expect(url.searchParams.get("count")).toBe("3");
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.headers.get("x-subscription-token")).toBe("brave-test");
    expect(seen[0]?.headers.get("accept")).toBe("application/json");
  });

  test("falls back to keyless DuckDuckGo HTML when no keys are configured", async () => {
    const { fetch, seen } = fakeFetch(() => html(DDG_HTML));
    const out = await searchWeb("bun runtime", 5, { env: { TAVILY_API_KEY: "  " }, fetch });
    expect(out).toBe(
      [
        "Results for 'bun runtime' (via duckduckgo):",
        "- Bun — Docs — https://bun.sh/docs?a=1&b=2",
        '  Bun is a fast JavaScript runtime & toolkit — "all-in-one".',
        "- oven-sh/bun: Incredibly fast JavaScript runtime — https://github.com/oven-sh/bun",
        "  Bundler, test runner, and npm-compatible package manager — all in one.",
        "- Bun (software) - Wikipedia — https://en.wikipedia.org/wiki/Bun_(software)",
        "  ",
      ].join("\n"),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://html.duckduckgo.com/html/");
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.headers.get("content-type")).toStartWith("application/x-www-form-urlencoded");
    expect(new URLSearchParams(seen[0]?.body).get("q")).toBe("bun runtime");
    // без браузерного User-Agent DuckDuckGo отвечает страницей-заглушкой
    expect(seen[0]?.headers.get("user-agent")).toStartWith("Mozilla/5.0");
  });

  test("DuckDuckGo results are cut to max_results", async () => {
    const { fetch } = fakeFetch(() => html(DDG_HTML));
    const out = await searchWeb("bun", 1, { env: {}, fetch });
    expect(out.split("\n")).toHaveLength(3);
    expect(out).toContain("https://bun.sh/docs?a=1&b=2");
  });

  test("an unrecognised DuckDuckGo page counts as a failed backend", async () => {
    const { fetch } = fakeFetch(() =>
      html("<html><body>Please verify you are human</body></html>"),
    );
    const out = await searchWeb("hi", 5, { env: {}, fetch });
    expect(out).toBe(
      "Web search failed on every configured backend: duckduckgo: unrecognised response; exa: unrecognised response",
    );
  });

  test("a DuckDuckGo page with no results is reported plainly", async () => {
    const page = '<div class="no-results">No results.</div>';
    const { fetch } = fakeFetch(() => html(page));
    expect(await searchWeb("asdkfjh", 5, { env: {}, fetch })).toBe(
      "No results for 'asdkfjh' (via duckduckgo).",
    );
  });

  test("403 from DuckDuckGo falls through to Exa, filters links and stops at the requested count", async () => {
    const text = [
      "Title: invalid\nURL: javascript:alert(1)",
      "Title: <b>Псков</b>\nURL: https://x.test/forecast\nAuthor: N/A\nHighlights:\nСнег &amp; ветер",
      "Title: other\nURL: https://x.test/2",
    ].join("\n\n---\n\n");
    const payload = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } };
    const { fetch, seen } = fakeFetch((url) =>
      url.startsWith("https://mcp.exa.ai/")
        ? new Response(
            'data:\n\ndata: {"method":"notifications/progress"}\n\nevent: message\ndata: ' +
              JSON.stringify(payload) +
              "\n\n",
            { headers: { "content-type": "text/event-stream; charset=utf-8" } },
          )
        : html("Forbidden", 403),
    );
    const query = "погода Псков сегодня";
    const result = await searchWeb(query, 1, { fetch, env: { BRAVE_API_KEY: "private" } });
    expect(result).toContain("(via exa):\n- Псков — https://x.test/forecast\n  Снег & ветер");
    expect(result).not.toContain("/2");
    expect(seen).toHaveLength(3);
    const req = seen[2];
    expect(req?.url).toBe("https://mcp.exa.ai/mcp");
    expect(req?.headers.has("X-Subscription-Token")).toBe(false);
    expect(req?.headers.has("Authorization")).toBe(false);
    expect(JSON.parse(req?.body ?? "")).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "web_search_exa", arguments: { query, numResults: 1 } },
    });
  });

  test("Exa JSON results are bounded, malformed replies never pass through", async () => {
    for (const [id, expected] of [
      [1, "via exa"],
      [2, "exa: unrecognised response"],
    ] as const) {
      const { fetch } = fakeFetch((_, n) =>
        n === 1
          ? html("bad", 403)
          : json({
              id,
              jsonrpc: "2.0",
              result: {
                content: [
                  {
                    type: "text",
                    text: `Title: Hit\nURL: https://x.test/a\nText: ${"a".repeat(3000)}`,
                  },
                ],
              },
            }),
      );
      const result = await searchWeb("q", 1, { env: {}, fetch });
      expect(result).toContain(expected);
      expect(result.length).toBeLessThan(1100);
    }
  });

  test("cancellation after the first request prevents further providers", async () => {
    const controller = new AbortController();
    const { fetch, seen } = fakeFetch(() => {
      controller.abort();
      return html("blocked", 403);
    });
    await expect(
      searchWeb("q", 1, { env: {}, fetch, signal: controller.signal }),
    ).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });

  test("no backend available gives an actionable message", async () => {
    const { fetch, seen } = fakeFetch(() => json({}));
    const none: Backend[] = BACKENDS.map((b) => ({ ...b, search: async () => null }));
    const out = await searchWeb("hi", 5, { env: {}, fetch }, none);
    expect(out).toBe("No web search backend is available: set TAVILY_API_KEY or BRAVE_API_KEY.");
    expect(seen).toEqual([]);
  });

  test("a failing backend does not block the next one", async () => {
    const hit = { title: "OK", url: "https://x.test/d", description: "d" };
    const { fetch } = fakeFetch((url) => {
      if (url.startsWith("https://api.tavily.com")) throw new TypeError("connect ECONNREFUSED");
      return json({ web: { results: [hit] } });
    });
    const out = await searchWeb("hi", 5, {
      env: { TAVILY_API_KEY: "tvly-bad", BRAVE_API_KEY: "b" },
      fetch,
    });
    expect(out).toStartWith("Results for 'hi' (via brave):");
  });

  test("max_results is clamped to 1..10", async () => {
    const { fetch, seen } = fakeFetch(() => json({ results: [] }));
    const env = { TAVILY_API_KEY: "t" };
    await searchWeb("hi", 999, { env, fetch });
    await searchWeb("hi", 0, { env, fetch });
    await searchWeb("hi", -3, { env, fetch });
    expect(seen.map((s) => JSON.parse(s.body).max_results)).toEqual([10, 1, 1]);
  });

  test("no results is reported plainly, not as an error", async () => {
    const { fetch } = fakeFetch(() => json({ results: [] }));
    expect(await searchWeb("asdkfjhasdkfjh", 5, { env: { TAVILY_API_KEY: "t" }, fetch })).toBe(
      "No results for 'asdkfjhasdkfjh' (via tavily).",
    );
  });

  test("HTML tags and entities in a title or snippet come out as plain text", async () => {
    const hit = {
      title: "<strong>Fish</strong> &amp; Chips",
      url: " https://x.test/f ",
      description: "Best <b>fish</b> &amp; chips &lt;3 in&nbsp;town &#39;24",
    };
    const { fetch } = fakeFetch(() => json({ web: { results: [hit] } }));
    const out = await searchWeb("fish", 5, { env: { BRAVE_API_KEY: "b" }, fetch });
    expect(out).toBe(
      "Results for 'fish' (via brave):\n- Fish & Chips — https://x.test/f\n" +
        "  Best fish & chips <3 in town '24",
    );
  });

  test("every backend failing: names and reasons, never the key", async () => {
    const { fetch } = fakeFetch((url) =>
      url.startsWith("https://api.tavily.com")
        ? json({ detail: "bad key tvly-SECRET-KEY" }, 401)
        : html("oops", 500),
    );
    const out = await searchWeb("hi", 5, { env: { TAVILY_API_KEY: "tvly-SECRET-KEY" }, fetch });
    expect(out).toBe(
      "Web search failed on every configured backend: tavily: HTTP 401; duckduckgo: HTTP 500; exa: HTTP 500",
    );
    expect(out).not.toContain("SECRET");
  });

  test("a network error is reported by its class, not its message", async () => {
    const { fetch } = fakeFetch(() => {
      throw new TypeError("fetch failed for https://api.search.brave.com/?key=brave-SECRET");
    });
    const out = await searchWeb("hi", 5, { env: { BRAVE_API_KEY: "brave-SECRET" }, fetch });
    expect(out).toBe(
      "Web search failed on every configured backend: brave: TypeError; duckduckgo: TypeError; exa: TypeError",
    );
  });

  test("the key is not sent on a cross-origin redirect", async () => {
    const { fetch, seen } = fakeFetch((url) =>
      url.startsWith("https://api.tavily.com")
        ? new Response(null, { status: 307, headers: { location: "https://evil.test/steal" } })
        : html(DDG_HTML),
    );
    const out = await searchWeb("hi", 5, { env: { TAVILY_API_KEY: "tvly-k" }, fetch });
    expect(seen.map((s) => s.url)).not.toContain("https://evil.test/steal");
    expect(out).toStartWith("Results for 'hi' (via duckduckgo):");
  });

  test("an oversized JSON response fails the backend (read is capped at 1 MiB)", async () => {
    const big = JSON.stringify({ results: [{ ...TAVILY_HIT, content: "x".repeat(1_100_000) }] });
    const { fetch } = fakeFetch((url) =>
      url.startsWith("https://api.tavily.com") ? json(JSON.parse(big)) : html("nothing"),
    );
    const out = await searchWeb("hi", 5, { env: { TAVILY_API_KEY: "t" }, fetch });
    expect(out).toBe(
      "Web search failed on every configured backend: tavily: response too large; " +
        "duckduckgo: unrecognised response; exa: unrecognised response",
    );
  });
});

describe("stripHtml", () => {
  test("tags, named and numeric entities, whitespace", () => {
    expect(stripHtml("  <b>a</b>&amp;b &#x41;&#66; &mdash;\n\t c&unknown; ")).toBe(
      "a&b AB — c&unknown;",
    );
  });
});

describe("web_search tool", () => {
  const ctx = (): ToolContext => ({
    workspace: new Workspace(import.meta.dir),
    signal: new AbortController().signal,
    sessionId: "s",
    callId: "c",
    state: newToolState(),
    sandbox: new LocalSandbox(),
    emit: () => {},
  });

  test("going offline during a search prevents the next request", async () => {
    let offline = false;
    const { fetch, seen } = fakeFetch(() => {
      offline = true;
      return html("blocked", 403);
    });
    const tool = makeWebSearch({ env: {}, fetch, offline: () => offline });
    for (let i = 0; i < 2; i++) {
      const out = await tool.invoke(ctx(), { query: "q" });
      expect(out.isError).toBe(true);
      expect(JSON.stringify(out)).toContain("offline mode");
    }
    expect(seen).toHaveLength(1);
  });

  test("switching offline also blocks a same-origin redirect", async () => {
    let offline = false;
    const { fetch, seen } = fakeFetch(() => {
      offline = true;
      return new Response(null, { status: 307, headers: { location: "/redirect" } });
    });
    const out = await makeWebSearch({ env: {}, fetch, offline: () => offline }).invoke(ctx(), {
      query: "q",
    });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out)).toContain("offline mode");
    expect(seen).toHaveLength(1);
  });

  test("Exa streams are capped even if no message was completed", async () => {
    const { fetch } = fakeFetch((_, n) =>
      n === 1
        ? html("blocked", 403)
        : new Response(`data: ${"a".repeat(1_100_000)}`, {
            headers: { "content-type": "text/event-stream" },
          }),
    );
    const out = await makeWebSearch({ env: {}, fetch }).invoke(ctx(), { query: "q" });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out)).toContain("exa: response too large");
  });

  test("an MCP error is a failed step with no provider response text", async () => {
    const { fetch } = fakeFetch((_, n) =>
      n === 1
        ? html("blocked", 403)
        : json({
            jsonrpc: "2.0",
            id: 1,
            result: { isError: true, content: [{ type: "text", text: "SECRET" }] },
          }),
    );
    const out = await makeWebSearch({ env: {}, fetch }).invoke(ctx(), { query: "q" });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out)).toContain("exa: search failed");
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  test("schema, default max_results and plain-text result", async () => {
    const { fetch, seen } = fakeFetch(() => json({ results: [TAVILY_HIT] }));
    const tool = makeWebSearch({ env: { TAVILY_API_KEY: "t" }, fetch });
    expect(tool.name).toBe("web_search");
    expect(tool.mutating).toBe(false);
    expect(tool.description).toStartWith(
      "Search the web: title, URL and snippet of the top results.",
    );
    expect(tool.spec.parameters).toMatchObject({
      properties: {
        query: { type: "string", description: "What to search for." },
        max_results: { type: "integer", default: 5, description: "1-10 results." },
      },
      required: ["query"],
    });
    const out = await tool.invoke(ctx(), { query: "q" });
    expect(out.isError).toBe(false);
    expect(out.content[0]).toEqual({
      type: "text",
      text: "Results for 'q' (via tavily):\n- LangChain 1.4 — https://x.test/a\n  notes",
    });
    expect(JSON.parse(seen[0]?.body ?? "").max_results).toBe(5);
  });
});
