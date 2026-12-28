import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { EventRule } from "@luna/protocol";
import { evaluateEvents, eventBody } from "../src/server/events/conditions.ts";
import { EventProblem, type ScanOptions } from "../src/server/events/types.ts";
import { scanWeb } from "../src/server/events/web.ts";
import { sourceUrl } from "../src/server/events/web-http.ts";

type Source = Extract<EventRule["source"], { type: "web" }>;
const url = "https://news.example:8443/list?page=1";
const ip = { family: 4, address: "93.184.216.34", ttl: 0 } as const;
const modified = "Wed, 21 Oct 2015 07:28:00 GMT";
const headers = { etag: 'W/"rev-1"', "last-modified": modified };

function network() {
  const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([ip]);
  const send = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Запрос без фикстуры"));
  return { dns, send };
}

let net: ReturnType<typeof network>;
let source: Source;
beforeEach(() => {
  net = network();
  source = { type: "web", url, mode: "posts" };
});
afterEach(() => {
  net.send.mockRestore();
  net.dns.mockRestore();
});

function scan(cursor?: string, options: Partial<ScanOptions> = {}) {
  return scanWeb(source, cursor, {
    preview: false,
    needText: true,
    signal: new AbortController().signal,
    now: 0,
    allowUrl: () => true,
    ...options,
  });
}

function reply(text: string, extra: Record<string, string> = {}) {
  net.send.mockResolvedValueOnce(
    new Response(text, { headers: { "content-type": "text/html", ...extra } }),
  );
}

function requestHeaders(index: number) {
  return new Headers(net.send.mock.calls[index]?.[1]?.headers);
}

function article(n: number) {
  return `<article><h2><a href="/post/${n}#section">Заголовок ${n}</a></h2>
    <p>Текст <b>статьи</b> &amp; новости</p></article>`;
}

test("проверенный IP без повторного DNS, исходные Host и TLS, без учётных данных", async () => {
  reply(article(1));
  const checks: string[] = [];
  await scan(undefined, {
    allowUrl: (address) => {
      checks.push(address.href);
      return true;
    },
  });
  expect(checks).toEqual([url, url]);
  expect(net.dns).toHaveBeenCalledTimes(1);
  expect(net.dns).toHaveBeenCalledWith("news.example", { backend: "system" });
  const [target, init] = net.send.mock.calls[0] ?? [];
  expect(target).toBe("https://93.184.216.34:8443/list?page=1");
  expect(init).toMatchObject({
    method: "GET",
    proxy: false,
    credentials: "omit",
    redirect: "manual",
    tls: { serverName: "news.example" },
    keepalive: false,
  });
  const sent = requestHeaders(0);
  expect(sent.get("host")).toBe("news.example:8443");
  expect(sent.has("authorization")).toBe(false);
  expect(sent.has("cookie")).toBe(false);
});

test("только публичный HTTPS без секретов, до DNS", async () => {
  for (const raw of [
    "http://news.example/",
    "file:///data",
    "https://localhost./",
    "https://corp.local",
    "https://127.1",
    "https://[::1]",
    "https://[::ffff:192.168.4.4]",
    "https://[fc00::2]",
    "https://10.8.2.2",
    "https://100.64.1.2",
    "https://169.254.169.254",
    "https://172.31.1.1",
    "https://192.168.0.1",
    "https://[2001:db8::2]",
    "https://[2002:7f00:1::1]",
    "https://name:raw-secret@news.example",
    "https://news.example/?access_%74oken=raw-secret",
    "https://news.example/?X-Amz-Signature=raw-secret",
    "https://news.example/token/raw-secret",
    "https://news.example/#raw-secret",
  ]) {
    expect(() => sourceUrl(raw)).toThrow(EventProblem);
    source.url = raw;
    await expect(scan()).rejects.toThrow(
      /^Укажите публичный HTTPS-адрес без логина, пароля и токенов\.$/,
    );
  }
  expect(net.dns).not.toHaveBeenCalled();
  expect(net.send).not.toHaveBeenCalled();
});

test("отказ до DNS, отзыв разрешения после DNS и непубличный адрес среди ответов", async () => {
  await expect(scan(undefined, { allowUrl: () => false })).rejects.toThrow("запрещён");
  expect(net.dns).not.toHaveBeenCalled();
  let count = 0;
  await expect(scan(undefined, { allowUrl: () => ++count === 1 })).rejects.toThrow("запрещён");
  net.dns.mockResolvedValueOnce([ip, { family: 6, address: "fe80::1", ttl: 0 }]);
  await expect(scan()).rejects.toThrow("публичный");
  expect(net.send).not.toHaveBeenCalled();
});

test("сайт с публичным IPv6, без автоматического перехода по Location", async () => {
  net.dns.mockResolvedValue([{ family: 6, address: "2606:4700:4700::1111", ttl: 0 }]);
  net.send.mockResolvedValue(
    new Response(null, {
      status: 302,
      headers: { location: "https://private.example/?token=raw-secret" },
    }),
  );
  await expect(scan()).rejects.toThrow(
    /^Сайт перенаправляет запрос\. Укажите конечный HTTPS-адрес\.$/,
  );
  expect(net.send.mock.calls[0]?.[0]).toBe("https://[2606:4700:4700::1111]:8443/list?page=1");
  expect(net.send).toHaveBeenCalledTimes(1);
  expect(net.dns).toHaveBeenCalledTimes(1);
});

test("ошибки сети, HTTP и парсера не раскрывают адрес, тело и сообщения транспорта", async () => {
  net.send.mockRejectedValueOnce(new Error("raw-secret"));
  net.send.mockResolvedValueOnce(
    new Response("raw-secret", { status: 500, statusText: "raw-secret" }),
  );
  reply("<rss><raw-secret>", { "content-type": "application/rss+xml" });
  reply('<!DOCTYPE rss [<!ENTITY secret "raw-secret">]><rss><channel/></rss>');
  for (let i = 0; i < 4; i++) {
    const error = await scan().catch((e) => e);
    expect(error).toBeInstanceOf(EventProblem);
    expect(error.message).not.toContain("raw-secret");
    expect(error.message).not.toContain("news.example");
  }
});

test("лимит объявленного и реально прочитанного тела, неподходящий MIME", async () => {
  reply("short", { "content-length": "1048577" });
  await expect(scan()).rejects.toThrow("1 МиБ");
  let cancelled = false;
  net.send.mockResolvedValueOnce(
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(1024 * 1024));
          c.enqueue(new Uint8Array(1));
        },
        cancel() {
          cancelled = true;
        },
      }),
    ),
  );
  await expect(scan()).rejects.toThrow("1 МиБ");
  expect(cancelled).toBe(true);
  reply("not a page", { "content-type": "application/pdf" });
  await expect(scan()).rejects.toThrow("HTML");
});

test("отмена до проверки, во время DNS и во время чтения прерывает работу", async () => {
  await expect(scan(undefined, { signal: AbortSignal.abort() })).rejects.toThrow("отменена");
  expect(net.dns).not.toHaveBeenCalled();
  const lookup = Promise.withResolvers<(typeof ip)[]>();
  net.dns.mockReturnValueOnce(lookup.promise);
  const dnsAbort = new AbortController();
  const pending = scan(undefined, { signal: dnsAbort.signal });
  dnsAbort.abort("raw-secret");
  await expect(pending).rejects.toThrow("отменена");
  lookup.resolve([ip]);
  await Promise.resolve();
  expect(net.send).not.toHaveBeenCalled();

  const controller = new AbortController();
  const reading = Promise.withResolvers<void>();
  let cancelled = false;
  net.send.mockResolvedValueOnce(
    new Response(
      new ReadableStream(
        {
          pull() {
            reading.resolve();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      ),
    ),
  );
  const result = scan(undefined, { signal: controller.signal });
  await reading.promise;
  controller.abort();
  await expect(result).rejects.toThrow("отменена");
  expect(cancelled).toBe(true);
});

test("контрольная точка, условный GET, независимая проба и устойчивость к повторам", async () => {
  reply(article(1), headers);
  const start = await scan();
  expect(start.items).toEqual([]);
  expect(start.cursor).not.toContain("Заголовок");
  expect(start.cursor).not.toContain("news.example");
  net.send.mockResolvedValueOnce(new Response(null, { status: 304 }));
  expect(await scan(start.cursor)).toEqual(start);
  expect(requestHeaders(1).get("if-none-match")).toBe(headers.etag);
  expect(requestHeaders(1).get("if-modified-since")).toBe(modified);

  const html = `<nav><a href="/login">Войти</a></nav>${article(2)}${article(1)}${article(2)}`;
  reply(html);
  const preview = await scan(start.cursor, { preview: true });
  expect(requestHeaders(2).has("if-none-match")).toBe(false);
  expect(requestHeaders(2).has("if-modified-since")).toBe(false);
  expect(preview.cursor).toBe(start.cursor);
  expect(preview.items).toHaveLength(2);
  reply(html);
  const update = await scan(start.cursor);
  expect(update.items).toEqual(preview.items.slice(0, 1));
  expect(update.items[0]).toMatchObject({
    label: "Заголовок 2",
    text: "Заголовок 2 Текст статьи & новости",
    url: "https://news.example:8443/post/2",
  });
  reply(article(1));
  const reduced = await scan(update.cursor);
  reply(article(1) + article(2).replace("Заголовок", "Исправлено"));
  expect((await scan(reduced.cursor)).items).toEqual([]);
});

test("неизвестный, повреждённый, чужой и слишком большой курсор задают новую точку отсчёта", async () => {
  reply(article(0), headers);
  const start = await scan();
  source.url = "https://other.example/";
  for (const cursor of [start.cursor, "{", "null", '{"v":0}', "x".repeat(128 * 1024 + 1)]) {
    reply(article(1));
    const result = await scan(cursor);
    expect(result.items).toEqual([]);
    expect(requestHeaders(net.send.mock.calls.length - 1).has("if-none-match")).toBe(false);
  }
});

test("лимит в пять записей действует только для пробы, шестая не теряется между опросами", async () => {
  reply(article(0));
  const start = await scan();
  const news = Array.from({ length: 6 }, (_, n) => article(n + 1));
  reply(news.join(""), headers);
  const probe = await scan(start.cursor, { preview: true });
  expect(probe.items).toHaveLength(5);
  expect(probe.detail).toContain("5 из 6");
  expect(probe.cursor).toBe(start.cursor);
  reply(news.join(""), headers);
  const first = await scan(start.cursor);
  expect(first.items).toHaveLength(6);
  expect(first.items.slice(0, 5)).toEqual(probe.items);
  expect(first.items[5]?.label).toBe("Заголовок 6");
  expect(first.detail).toBeUndefined();
  reply(news.slice(0, 5).join(""));
  const second = await scan(first.cursor);
  expect(second.items).toEqual([]);
  expect(requestHeaders(3).get("if-none-match")).toBe(headers.etag);
  expect(requestHeaders(3).get("if-modified-since")).toBe(modified);
  reply(news.join(""));
  expect((await scan(second.cursor)).items).toEqual([]);
});

test("опрос выдаёт до 128 новых записей, остаток не блокируется условным GET", async () => {
  reply(article(0));
  const start = await scan();
  const news = Array.from({ length: 130 }, (_, n) => article(n)).join("");
  reply(news, headers);
  const first = await scan(start.cursor, { needText: false });
  expect(first.items).toHaveLength(128);
  expect(first.items.at(-1)?.label).toBe("Заголовок 128");
  expect(first.items[0]).not.toHaveProperty("text");
  reply(news, headers);
  const rest = await scan(first.cursor);
  expect(requestHeaders(2).has("if-none-match")).toBe(false);
  expect(requestHeaders(2).has("if-modified-since")).toBe(false);
  expect(rest.items.map((item) => item.label)).toEqual(["Заголовок 129"]);
  reply(news, headers);
  expect((await scan(rest.cursor)).items).toEqual([]);
  expect(requestHeaders(3).get("if-none-match")).toBe(headers.etag);
});

test("при удалении первой записи старая 129-я не становится новостью", async () => {
  const news = Array.from({ length: 129 }, (_, n) => article(n));
  reply(news.join(""));
  const start = await scan();
  reply(news.slice(1).join(""));
  const reduced = await scan(start.cursor);
  expect(reduced.items).toEqual([]);
  reply(news.join("") + article(129));
  expect((await scan(reduced.cursor)).items.map((item) => item.label)).toEqual(["Заголовок 129"]);
});

test("HTML и обычный текст по-прежнему ограничены 512 уникальными публикациями", async () => {
  const titles = Array.from({ length: 513 }, (_, n) => `Новость ${n}`);
  const posts = titles.map((title) => `<h2>${title}</h2>`);
  reply(posts.slice(0, 512).join(""));
  const start = await scan();
  expect(JSON.parse(start.cursor).seen).toHaveLength(512);
  reply(posts.join(""));
  await expect(scan(start.cursor)).rejects.toThrow("512");
  reply(titles.join("\n"), { "content-type": "text/plain" });
  await expect(scan()).rejects.toThrow("512");
});

test("заголовки с описанием, списки без закрывающего li и самостоятельные ссылки", async () => {
  reply(`<h1>Обзор</h1><h2>Первый &amp; важный</h2><p>Текст анонса</p>
    <ul><li><a href="next">Второй</a><li><a href="/third">Третий</a></ul>
    <a href="/fourth?p=1&amp;lang=ru">Четвёртый</a>`);
  const result = await scan(undefined, { preview: true });
  expect(result.items.map((i) => [i.label, i.text, i.url])).toEqual([
    ["Первый & важный", "Первый & важный Текст анонса", url],
    ["Второй", "Второй", "https://news.example:8443/next"],
    ["Третий", "Третий", "https://news.example:8443/third"],
    ["Четвёртый", "Четвёртый", "https://news.example:8443/fourth?p=1&lang=ru"],
  ]);
  reply("<p>Короткая заметка</p><p>Вторая заметка</p>");
  expect((await scan(undefined, { preview: true })).items.map((i) => i.label)).toEqual([
    "Короткая заметка",
    "Вторая заметка",
  ]);
});

test("RSS, CDATA и разметка внутри описания, дедупликация по guid", async () => {
  const feed = (title: string) => `<?xml version="1.0"?>
  <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
    <channel><title>Новости</title><item>
      <guid isPermaLink="false">post-001</guid>
      <title>${title}</title><link>/release?x=1&amp;y=2</link>
      <description><![CDATA[<p>Новое <b>описание</b> &amp; текст</p><script>лишнее</script>]]></description>
      <content:encoded>&lt;b&gt;Важное&lt;/b&gt; обновление</content:encoded>
    </item></channel></rss>`;
  reply(feed("Отчёт &#8470; 1"), { "content-type": "application/rss+xml; charset=utf-8" });
  const result = await scan(undefined, { preview: true });
  expect(result.items).toMatchObject([
    {
      label: "Отчёт № 1",
      url: "https://news.example:8443/release?x=1&y=2",
      text: "Отчёт № 1 Новое описание & текст Важное обновление",
    },
  ]);
  reply(feed("Первый"), { "content-type": "text/xml" });
  const start = await scan();
  expect(start.cursor).not.toContain("post-001");
  reply(feed("Обновлённый").replace("release?", "another?"));
  expect((await scan(start.cursor)).items).toEqual([]);
});

test("RSS без guid и ссылки различает одноимённые записи по дате и описанию", async () => {
  const entry = (day: number, description: string) =>
    `<item><title>Выпуск</title><pubDate>${day} Jan 2026 12:00:00 GMT</pubDate>
      <description>${description}</description></item>`;
  const feed = (...items: string[]) => `<rss><channel>${items.join("")}</channel></rss>`;
  const original = entry(1, "Утро");
  reply(feed(original));
  const start = await scan();
  const news = feed(entry(2, "Утро"), entry(2, "Вечер"), original, entry(2, "Вечер"));
  reply(news);
  const update = await scan(start.cursor);
  expect(update.items.map((item) => item.text)).toEqual(["Выпуск Утро", "Выпуск Вечер"]);
  expect(update.cursor).not.toContain("Вечер");
  reply(news);
  expect((await scan(update.cursor)).items).toEqual([]);
});

test("Atom выбирает alternate, читает XHTML и не переходит на адрес публикации", async () => {
  const feed = (entry: string) => `<feed xmlns="http://www.w3.org/2005/Atom">
      <title>Новости</title>${entry}</feed>`;
  reply(feed(""));
  const start = await scan();
  reply(
    feed(`<entry><id>urn:123</id><title type="text">Релиз</title>
    <link rel="self" href="/self"/><link rel="alternate" href="https://blog.example/post#start"/>
    <summary>Итоги</summary><content type="xhtml">
       <div xmlns="http://www.w3.org/1999/xhtml"><p>Первый абзац</p><p>Второй</p></div>
    </content></entry>`),
    { "content-type": "application/atom+xml" },
  );
  const result = await scan(start.cursor);
  expect(result.items).toMatchObject([
    {
      label: "Релиз",
      url: "https://blog.example/post",
      text: "Релиз Итоги Первый абзац Второй",
    },
  ]);
  expect(net.dns).toHaveBeenCalledTimes(2);
  expect(net.send).toHaveBeenCalledTimes(2);
});

test("неподходящие ссылки не попадают в уведомления и курсор", async () => {
  const unsafe = [
    "javascript:alert(1)",
    "http://news.example/raw-secret",
    "https://127.0.0.1/raw-secret",
    "https://name:raw-secret@news.example/",
    "/path?token=raw-secret",
  ];
  reply(
    unsafe
      .map((href, i) => `<article><h2><a href="${href}">Публикация ${i}</a></h2></article>`)
      .join(""),
  );
  const result = await scan(undefined, { preview: true });
  expect(result.items.map((i) => i.url)).toEqual(unsafe.map(() => url));
  expect(JSON.stringify(result)).not.toContain("raw-secret");
  reply(
    "<rss><channel><item><title>Статья</title><link>https://site.example/?key=raw-secret</link></item></channel></rss>",
  );
  expect((await scan(undefined, { preview: true })).items[0]?.url).toBe(url);
});

test("change реагирует на видимый текст, игнорирует разметку и скрытое содержимое", async () => {
  source.mode = "change";
  reply("<title>Прогноз</title><p>Завтра  дождь</p><script>first()</script>");
  const start = await scan();
  reply(`<title>Прогноз</title><p>Завтра <b>дождь</b></p>
    <style>red</style><script>second()</script><p hidden>ветер</p>
    <span aria-hidden="true">холодно</span><template>жарко</template>`);
  expect((await scan(start.cursor)).items).toEqual([]);
  reply("<title>Прогноз</title><p>Завтра снег</p>");
  const update = await scan(start.cursor);
  expect(update.items).toMatchObject([{ label: "Прогноз", text: "Прогноз Завтра снег", url }]);
  reply("<title>Прогноз</title><p>Завтра снег</p>");
  expect((await scan(update.cursor)).items).toEqual([]);
  reply("<title>Прогноз</title><p>Завтра дождь</p>");
  expect((await scan(update.cursor)).items).toHaveLength(1);
});

test("ограничение текста не скрывает изменение в конце страницы", async () => {
  const long = "я".repeat(70_000);
  source.mode = "change";
  reply(`<p>${long}А</p>`);
  const start = await scan();
  reply(`<p>${long}Б</p>`);
  const update = await scan(start.cursor);
  expect(update.items[0]?.text).toHaveLength(65_536);
  expect(update.items[0]?.label).toHaveLength(200);
  source.mode = "posts";
  reply(`<article><h2>Новость</h2><p>${long}</p></article>`);
  expect((await scan(undefined, { preview: true })).items[0]?.text).toHaveLength(16_384);
});

test("смысловая проверка change получает изменённый блок большой страницы без текста в курсоре", async () => {
  source.mode = "change";
  const semantic = { semantic: true };
  const head = `Старое начало ${"a".repeat(91_111)}`;
  const page = (value: string) => `<p>${head} ${value} ${"b".repeat(780_000)}</p>`;
  reply(page("Было"), headers);
  const start = await scan(undefined, semantic);
  expect(start.items).toEqual([]);
  expect(start.cursor).not.toContain("Старое");
  expect(start.cursor).not.toContain("Было");
  expect(Buffer.byteLength(start.cursor)).toBeLessThanOrEqual(128 * 1024);
  net.send.mockResolvedValueOnce(new Response(null, { status: 304 }));
  const same = await scan(start.cursor, semantic);
  reply(page("Вышла новая модель"));
  const update = await scan(same.cursor, semantic);
  expect(update.items[0]?.text).toContain("Вышла новая модель");
  expect(update.items[0]?.text?.length).toBeLessThanOrEqual(2500);
  expect(update.cursor).not.toContain("Вышла");
  reply(page("Вышла новая модель"));
  expect((await scan(update.cursor, semantic)).items).toEqual([]);
  reply(`<p>${head} Итог</p>`);
  const shorter = await scan(update.cursor, semantic);
  expect(shorter.items[0]?.text).toContain("Итог");
});

test("change различает символы на стыке блоков и сохраняет контекст при удалении хвоста", async () => {
  source.mode = "change";
  const semantic = { semantic: true };
  const prefix = "a".repeat(81 * 1024 - 1);
  const suffix = "b".repeat(12 * 1024 - 1);
  reply(`<p>${prefix}😀${suffix}Хвост</p>`);
  const start = await scan(undefined, semantic);
  reply(`<p>${prefix}😁${suffix}Хвост</p>`);
  const update = await scan(start.cursor, semantic);
  expect(update.items[0]?.text).toContain("😁");
  reply(`<p>${prefix}😁${suffix}</p>`);
  const shorter = await scan(update.cursor, semantic);
  expect(shorter.items[0]?.text?.endsWith("b".repeat(1024))).toBe(true);
});

test("ограничение числа записей и размера курсора, без повторов на неизменной странице", async () => {
  const html = Array.from({ length: 150 }, (_, n) => article(n)).join("");
  reply(html);
  let result = await scan();
  expect(result.detail).toContain("128");
  reply(html);
  expect((await scan(result.cursor)).items).toEqual([]);
  const seen = Array.from({ length: 512 }, (_, i) => i.toString(16).padStart(24, "0"));
  reply(article(151), headers);
  result = await scan(JSON.stringify({ ...JSON.parse(result.cursor), seen }));
  expect(result.items).toHaveLength(1);
  expect(result.cursor).not.toContain(seen.at(-1) ?? "");
  expect(JSON.parse(result.cursor).seen).toHaveLength(512);
  expect(Buffer.byteLength(result.cursor)).toBeLessThanOrEqual(16 * 1024);
  expect(result.cursor).not.toContain("Заголовок");
});

test("заголовки из курсора проверяются повторно, при смене режима сбрасываются", async () => {
  reply(article(1), headers);
  const start = await scan();
  const damaged = JSON.stringify({
    ...JSON.parse(start.cursor),
    etag: '"value"\r\nX-Secret: value',
    modified: "bad",
  });
  reply(article(1));
  await scan(damaged);
  expect(requestHeaders(1).has("if-none-match")).toBe(false);
  expect(requestHeaders(1).has("if-modified-since")).toBe(false);
  source.mode = "change";
  reply(article(1));
  expect((await scan(start.cursor)).items).toEqual([]);
  expect(requestHeaders(2).has("if-none-match")).toBe(false);
});

test("срок проверки распространяется и на DNS", async () => {
  const controller = new AbortController();
  const timer = spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  try {
    const lookup = Promise.withResolvers<(typeof ip)[]>();
    net.dns.mockReturnValueOnce(lookup.promise);
    const result = scan();
    controller.abort();
    await expect(result).rejects.toThrow("10 секунд");
    expect(timer).toHaveBeenCalledWith(10_000);
    lookup.resolve([ip]);
    await Promise.resolve();
    expect(net.send).not.toHaveBeenCalled();
  } finally {
    timer.mockRestore();
  }
});

test("ссылка в заголовке приоритетнее автора, рекламные метки не создают дубли", async () => {
  const news = (tag: string) => `<div role="article">
    <a href="/author">Автор</a><h3><a href="news?id=42&amp;utm_source=${tag}">Сводка</a></h3>
    <p>Описание</p></div>`;
  reply(news("first"));
  const example = await scan(undefined, { preview: true });
  expect(example.items).toMatchObject([
    { label: "Сводка", url: "https://news.example:8443/news?id=42" },
  ]);
  reply(news("first"));
  const start = await scan();
  reply(news("second"));
  expect((await scan(start.cursor)).items).toEqual([]);
});

test("ссылка на автора вне заголовка не объединяет разные публикации", async () => {
  const author = '<a href="/author">Автор</a>';
  const old = `<article>${author}<h2>Вчера</h2></article>`;
  reply(old);
  const start = await scan();
  reply(`<article><h2>Сегодня</h2><p>${author}</p></article>
    <article>${author}<h2>Завтра</h2></article>${old}`);
  expect((await scan(start.cursor)).items).toMatchObject([
    { label: "Сегодня", url },
    { label: "Завтра", url },
  ]);
});

test("заголовок и абзац со ссылкой «Читать далее» дают одно событие с описанием", async () => {
  const rule = EventRule.parse({
    type: "event",
    source,
    condition: { type: "all", text: "релиз, исправление" },
    intervalSeconds: 60,
  });
  reply('<h2>Релиз</h2><p>Важное исправление. <a href="/release">Читать далее</a></p>');
  const result = await scan(undefined, { preview: true });
  expect(result.items).toMatchObject([
    {
      label: "Релиз",
      text: "Релиз Важное исправление. Читать далее",
      url: "https://news.example:8443/release",
    },
  ]);
  expect(evaluateEvents(rule, result).status).toBe("match");
});

test("ссылка заголовка важнее ссылки из описания, соседние публикации остаются отдельными", async () => {
  reply(`<h2><a href="/post">Сводка</a></h2><p>Описание <a href="/more">Читать далее</a></p>
    <h2>Обзор</h2><p>Второй текст</p>`);
  const result = await scan(undefined, { preview: true });
  expect(result.items).toMatchObject([
    {
      label: "Сводка",
      text: "Сводка Описание Читать далее",
      url: "https://news.example:8443/post",
    },
    { label: "Обзор", text: "Обзор Второй текст", url },
  ]);
  reply('<p><a href="/a">Первая</a></p><p><a href="/b">Вторая</a></p>');
  const links = await scan(undefined, { preview: true });
  expect(links.items.map((item) => item.label)).toEqual(["Первая", "Вторая"]);
});

test("удаление UTM сохраняет кодировку и порядок остальных параметров ссылки", async () => {
  const link = (query: string) => `<h2><a href="/post?${query}">Публикация</a></h2>`;
  const clean = "q=два%20слова&amp;x=~a&amp;x=b%2Bc";
  const tagged = `utm_source=mail&amp;${clean}&amp;%75tm_medium=ref`;
  reply(link(tagged));
  const probe = await scan(undefined, { preview: true });
  expect(probe.items[0]?.url).toBe(new URL("/post?q=два%20слова&x=~a&x=b%2Bc", url).href);
  reply(link(tagged));
  const start = await scan();
  reply(link(clean));
  expect((await scan(start.cursor)).items).toEqual([]);
});

test("условие учитывает текст описания, напоминание содержит только заголовок и ссылку", async () => {
  const rule = EventRule.parse({
    type: "event",
    source,
    condition: { type: "all", text: "ЗАГОЛОВОК, статьи" },
    intervalSeconds: 60,
  });
  reply(article(1));
  const baseline = await scan();
  reply(article(2) + article(1));
  const result = evaluateEvents(rule, await scan(baseline.cursor));
  expect(result.status).toBe("match");
  const message = eventBody("Сводка", "reminder", result);
  expect(message).toContain("Сводка");
  expect(message).toContain("Заголовок 2");
  expect(message).toContain("https://news.example:8443/post/2");
  expect(message).not.toContain("Текст статьи");
});

test("URL с секретом в заголовке не попадает в сводку", async () => {
  reply("<h2>Обновление https://other.example/?token=raw-secret</h2>");
  const result = await scan(undefined, { preview: true, needText: false });
  expect(result.items[0]?.label).toContain("Обновление");
  expect(JSON.stringify(result)).not.toContain("raw-secret");
});
