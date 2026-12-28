import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { ScanOptions } from "../src/server/events/types.ts";
import { scanWeb } from "../src/server/events/web.ts";

const url = "https://news.example/feed";
const rssType = "application/rss+xml; charset=utf-8";
const modified = "Wed, 21 Oct 2015 07:28:00 GMT";
const cache = { etag: '"revision"', "last-modified": modified };

function network() {
  const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([
    { family: 4, address: "93.184.216.34", ttl: 0 },
  ]);
  const send = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Запрос без фикстуры"));
  return { dns, send };
}

let net: ReturnType<typeof network>;
beforeEach(() => {
  net = network();
});
afterEach(() => {
  net.send.mockRestore();
  net.dns.mockRestore();
});

function scan(
  cursor?: string,
  options: Partial<ScanOptions> = {},
  mode: "posts" | "change" = "posts",
) {
  return scanWeb({ type: "web", url, mode }, cursor, {
    preview: false,
    needText: true,
    signal: new AbortController().signal,
    now: 0,
    allowUrl: () => true,
    ...options,
  });
}

function reply(text: string, type = rssType) {
  net.send.mockResolvedValueOnce(
    new Response(text, { headers: { "content-type": type, ...cache } }),
  );
}

function sent() {
  return new Headers(net.send.mock.calls.at(-1)?.[1]?.headers);
}

function rss(items: string[]) {
  return `<rss version="2.0"><channel><title>Новости</title>${items.join("")}</channel></rss>`;
}

function item(n: number, description = `<![CDATA[<p>Описание <b>${n}</b></p>]]>`) {
  return `<item><guid>article-${n}</guid><link>/articles/${n}</link>
    <title>Выпуск ${n}</title><pubDate>${modified}</pubDate>
    <description>${description}</description></item>`;
}

function padded(xml: string, bytes: number) {
  const result = xml.padEnd(xml.length + bytes - Buffer.byteLength(xml));
  expect(Buffer.byteLength(result)).toBe(bytes);
  return result;
}

test("RSS из 1492 статей не рассылает архив при старте, перестановке и возврате записей", async () => {
  const archive = Array.from({ length: 1492 }, (_, n) =>
    item(n).replace("</p>", ` ${"a".repeat(380)}</p>`),
  );
  reply(padded(rss(archive), 918_604));
  const start = await scan(undefined, { semantic: true });
  expect(start.items).toEqual([]);
  expect(JSON.parse(start.cursor).seen).toHaveLength(1492);
  expect(start.cursor).not.toContain("article-");
  expect(start.cursor).not.toContain("Описание");
  net.send.mockResolvedValueOnce(new Response(null, { status: 304 }));
  expect((await scan(start.cursor, { semantic: true })).items).toEqual([]);
  expect(sent().get("if-none-match")).toBe(cache.etag);

  reply(rss(archive.slice(1).reverse()));
  const reduced = await scan(start.cursor, { semantic: true });
  expect(reduced.items).toEqual([]);
  reply(rss([item(1492), ...archive, item(1492)]));
  const update = await scan(reduced.cursor, { semantic: true });
  expect(update.items.map((i) => i.text)).toEqual(["Выпуск 1492 Описание 1492"]);
});

test("Atom до 2 МиБ, включая описания и записи без дат, не теряет дальний конец ленты", async () => {
  const entries = Array.from(
    { length: 1500 },
    (_, n) =>
      `<entry><id>urn:${n}</id><title>Обзор ${n}</title><summary>Текст ${n} ${"я".repeat(400)}</summary></entry>`,
  );
  const feed = (extra: string) => `<feed>${entries.join("")}${extra}</feed>`;
  reply(padded(feed(""), 2 * 1024 * 1024), "application/atom+xml");
  const start = await scan();
  expect(start.items).toEqual([]);
  reply(
    feed("<entry><id>urn:new</id><title>Новый</title><summary>Итоги</summary></entry>"),
    "text/xml",
  );
  const update = await scan(start.cursor);
  expect(update.items.map((i) => i.text)).toEqual(["Новый Итоги"]);
});

test("4096 отпечатков помещаются в курсор, 4097 записей отклоняются до смены снимка", async () => {
  const entries = Array.from({ length: 4096 }, (_, n) => item(n, "Краткое описание"));
  reply(rss(entries));
  const start = await scan();
  expect(JSON.parse(start.cursor).seen).toHaveLength(4096);
  expect(Buffer.byteLength(start.cursor)).toBeLessThanOrEqual(128 * 1024);
  reply(rss([...entries, item(4096)]));
  await expect(scan(start.cursor)).rejects.toThrow("4096");
  const updated = rss([
    ...Array.from({ length: 6 }, (_, n) => item(4096 + n)),
    ...entries.slice(6),
  ]);
  reply(updated);
  const first = await scan(start.cursor, { semantic: true });
  expect(first.items).toHaveLength(5);
  expect(Buffer.byteLength(first.cursor)).toBeLessThanOrEqual(128 * 1024);
  reply(updated);
  const update = await scan(first.cursor, { semantic: true });
  expect(update.items.map((i) => i.label)).toEqual(["Выпуск 4101"]);
  expect(JSON.parse(update.cursor).seen).toHaveLength(4096);
  expect(Buffer.byteLength(update.cursor)).toBeLessThanOrEqual(128 * 1024);
});

test("не читаем условные заголовки из слишком большого курсора или повреждённой очереди", async () => {
  reply(rss([item(0)]));
  const start = await scan();
  for (const cursor of [
    start.cursor.padEnd(128 * 1024 + 1),
    JSON.stringify({ ...JSON.parse(start.cursor), pending: ["сырой текст"] }),
  ]) {
    reply(rss([item(1)]));
    const result = await scan(cursor, { semantic: true });
    expect(result.items).toEqual([]);
    expect(sent().has("if-none-match")).toBe(false);
    expect(sent().has("if-modified-since")).toBe(false);
  }
});

test("смысловое условие берёт три примера и по пять новых постов, сначала остаток, затем снова 304", async () => {
  const semantic = { semantic: true };
  reply(rss([item(0)]));
  const start = await scan(undefined, semantic);
  const news = Array.from({ length: 8 }, (_, n) => item(n + 1));
  const xml = rss([item(0), ...news]);
  reply(xml);
  const probe = await scan(start.cursor, { ...semantic, preview: true });
  expect(probe.items).toHaveLength(3);
  expect(probe.detail).toContain("3 из 9");
  expect(probe.cursor).toBe(start.cursor);
  expect(sent().has("if-none-match")).toBe(false);

  reply(xml);
  const first = await scan(start.cursor, semantic);
  expect(first.items.map((i) => i.label)).toEqual([1, 2, 3, 4, 5].map((n) => `Выпуск ${n}`));
  expect(first.detail).toContain("5 из 8");
  expect(first.cursor).not.toContain("Описание");
  const more = rss([item(9), item(10), item(11), ...news, item(0)]);
  reply(more);
  const second = await scan(first.cursor, semantic);
  expect(sent().has("if-none-match")).toBe(false);
  expect(sent().has("if-modified-since")).toBe(false);
  expect(second.items.map((i) => i.label)).toEqual([6, 7, 8, 9, 10].map((n) => `Выпуск ${n}`));
  reply(more);
  const last = await scan(second.cursor, semantic);
  expect(sent().has("if-none-match")).toBe(false);
  expect(sent().has("if-modified-since")).toBe(false);
  expect(last.items.map((i) => i.text)).toEqual(["Выпуск 11 Описание 11"]);
  net.send.mockResolvedValueOnce(new Response(null, { status: 304 }));
  expect((await scan(last.cursor, semantic)).items).toEqual([]);
  expect(sent().get("if-none-match")).toBe(cache.etag);
  expect(sent().get("if-modified-since")).toBe(modified);
});

test("для изменения страницы смысловое условие получает текст только при изменении", async () => {
  const semantic = { semantic: true };
  reply(rss([item(1)]));
  const start = await scan(undefined, semantic, "change");
  expect(start.items).toEqual([]);
  reply(rss([item(1)]));
  expect((await scan(start.cursor, semantic, "change")).items).toEqual([]);
  reply(rss([item(2)]));
  const update = await scan(start.cursor, semantic, "change");
  expect(update.items.map((i) => i.text)).toEqual(["Новости Выпуск 2 Описание 2"]);
});

test("исчезновение отложенной публикации видно в истории, повтор не блокирует очередь", async () => {
  const semantic = { semantic: true };
  reply(rss([]));
  const start = await scan(undefined, semantic);
  const news = Array.from({ length: 6 }, (_, n) => item(n + 10));
  reply(rss(news));
  const first = await scan(start.cursor, semantic);
  const reduced = rss(news.slice(0, 5));
  reply(reduced);
  await expect(scan(first.cursor, semantic)).rejects.toThrow(/отложенных публикаций.*1/i);
  expect(sent().has("if-none-match")).toBe(false);
  reply(reduced);
  const retry = await scan(first.cursor, semantic);
  expect(retry.items).toEqual([]);
  expect(JSON.parse(retry.cursor).pending).toBeUndefined();
  reply(rss(news));
  expect((await scan(retry.cursor, semantic)).items.map((i) => i.label)).toEqual(["Выпуск 15"]);
});

test("проба не расходует повтор, вернувшаяся публикация проверяется перед новыми", async () => {
  const semantic = { semantic: true };
  reply(rss([]));
  const start = await scan(undefined, semantic);
  const news = Array.from({ length: 7 }, (_, n) => item(n));
  reply(rss(news));
  const batch = await scan(start.cursor, semantic);
  const missing = rss([item(7), item(6)]);
  reply(missing);
  const preview = await scan(batch.cursor, { ...semantic, preview: true });
  expect(preview.cursor).toBe(batch.cursor);
  reply(missing);
  await expect(scan(batch.cursor, semantic)).rejects.toThrow(/отложенных публикаций.*1/i);
  reply(rss([item(7), item(6), item(5)]));
  const retry = await scan(batch.cursor, semantic);
  expect(retry.items.map((i) => i.label)).toEqual(["Выпуск 5", "Выпуск 6", "Выпуск 7"]);
});

test("HTML-заглушка вместо RSS не меняет историю, включая очередь", async () => {
  const semantic = { semantic: true };
  const archive = Array.from({ length: 1492 }, (_, n) => item(n));
  reply("<html>Технические работы</html>", "text/html");
  const placeholder = await scan(undefined, semantic);
  reply(rss(archive));
  const start = await scan(placeholder.cursor, semantic);
  expect(start.items).toEqual([]);
  expect(JSON.parse(start.cursor).seen).toHaveLength(1492);
  reply("<html><h2>Технические работы</h2></html>", "text/html");
  await expect(scan(start.cursor, semantic)).rejects.toThrow("RSS");
  reply(rss(archive));
  expect((await scan(start.cursor, semantic)).items).toEqual([]);
  const news = rss(Array.from({ length: 6 }, (_, n) => item(n + 1492)));
  reply(news);
  const batch = await scan(start.cursor, semantic);
  reply("<html>Ошибка</html>", "text/html");
  await expect(scan(batch.cursor, semantic)).rejects.toThrow("RSS");
  reply(news);
  expect((await scan(batch.cursor, semantic)).items.map((i) => i.label)).toEqual(["Выпуск 1497"]);
});

test("миграция полного v1 один раз учитывает расширенный архив без смысловых пакетов", async () => {
  const archive = Array.from({ length: 1492 }, (_, n) => item(n));
  const semantic = { semantic: true };
  reply(rss(archive.slice(0, 512)));
  const { scope, seen } = JSON.parse((await scan(undefined, semantic)).cursor);
  reply(rss([...archive.slice(0, 512), item(512)]));
  const modern = await scan(JSON.stringify({ v: 2, feed: true, scope, seen }), semantic);
  expect(modern.items.map((i) => i.label)).toEqual(["Выпуск 512"]);
  const old = JSON.stringify({ v: 1, scope, seen, etag: cache.etag });
  net.send.mockResolvedValueOnce(new Response(null, { status: 304 }));
  const same = await scan(old, semantic);
  reply(rss(archive));
  const migrated = await scan(same.cursor, semantic);
  expect(migrated.items).toEqual([]);
  expect(JSON.parse(migrated.cursor).seen).toHaveLength(1492);
  expect(JSON.parse(migrated.cursor).pending).toBeUndefined();
  reply(rss([item(1492), ...archive]));
  const next = await scan(migrated.cursor, semantic);
  expect(next.items.map((i) => i.label)).toEqual(["Выпуск 1492"]);
  expect(sent().get("if-none-match")).toBe(cache.etag);
});

test("GUID и Atom id одинаковы для XML-ссылок и CDATA, декодирование однократное", async () => {
  for (const atom of [false, true]) {
    const feed = (id: string) =>
      atom
        ? `<feed><entry><id>${id}</id><title>Запись</title></entry></feed>`
        : rss([`<item><guid isPermaLink="false">${id}</guid><title>Запись</title></item>`]);
    reply(feed("A&amp;B"));
    const start = await scan();
    for (const id of ["A&#38;B", "A&#x26;B", "<![CDATA[A&B]]>"]) {
      reply(feed(id));
      expect((await scan(start.cursor)).items).toEqual([]);
    }
    reply(feed("<![CDATA[A&amp;B]]>"));
    expect((await scan(start.cursor)).items).toHaveLength(1);
  }
});

test("размер XML ограничен по заголовку и при чтении, остаётся защита от сложной разметки", async () => {
  net.send.mockResolvedValueOnce(
    new Response(rss([]), { headers: { "content-type": rssType, "content-length": "2097153" } }),
  );
  await expect(scan()).rejects.toThrow("2 МиБ");
  reply("я".repeat(1024 * 1024 + 1), "application/xml");
  await expect(scan()).rejects.toThrow("2 МиБ");
  reply(`<html>${"я".repeat(512 * 1024)}</html>`, "text/xml");
  await expect(scan()).rejects.toThrow("1 МиБ");
  reply(rss(["<tag/>".repeat(32_001)]));
  await expect(scan()).rejects.toThrow("сложная разметка");
});

test("даже маленькая лента после заглушки не запускает проверку архива и пустых постов", async () => {
  const semantic = { semantic: true };
  reply("<html>Идут работы</html>", "text/html");
  const placeholder = await scan(undefined, semantic);
  reply(rss([item(0), item(1)]));
  const baseline = await scan(placeholder.cursor, semantic);
  expect(baseline.items).toEqual([]);
  const empty = "<item><guid>empty</guid><link>https://news.example/test</link></item>";
  reply(rss([empty, item(1)]));
  expect((await scan(baseline.cursor, semantic)).items).toEqual([]);
  reply(rss([empty]));
  expect((await scan(undefined, { ...semantic, preview: true })).items).toEqual([]);
});

test("одна проверка охватывает изменения в шапке, новости и подвале страницы", async () => {
  const semantic = { semantic: true };
  const gap = "z".repeat(20_000);
  const page = (a: string, b: string, c: string) => `<p>${a} ${gap} ${b} ${gap} ${c}</p>`;
  reply(page("13:00", "Выйдет завтра", "v1"), "text/html");
  const baseline = await scan(undefined, semantic, "change");
  reply(page("14:05", "Вышла модель", "v2"), "text/html");
  const next = await scan(baseline.cursor, semantic, "change");
  const fragment = next.items[0]?.text;
  expect(fragment).toContain("14:05");
  expect(fragment).toContain("Вышла модель");
  expect(fragment).toContain("v2");
  expect(fragment?.length).toBeLessThanOrEqual(2400);
});
