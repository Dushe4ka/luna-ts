import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { processAlive } from "@luna/core";
import { createOcrProvider, ocrCacheKey, verifyOcrPack } from "../src/materials/ocr/provider.ts";

let dir: string;
let packPath: string;
let marker: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ocr test "));
  packPath = join(dir, "module.lunaocr");
  marker = join(dir, "started");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const signal = new AbortController().signal;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const page = { page: 2, png };

function largePage() {
  const header = Buffer.from(png.subarray(0, 33));
  header.writeUInt32BE(2000, 16);
  header.writeUInt32BE(2000, 20);
  header[25] = 0;
  header.writeUInt32BE(Bun.hash.crc32(header.subarray(12, 29)), 29);
  const compressed = deflateSync(Buffer.alloc(2001 * 2000));
  const chunk = Buffer.alloc(compressed.length + 12);
  chunk.writeUInt32BE(compressed.length);
  chunk.write("IDAT", 4);
  compressed.copy(chunk, 8);
  chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return { page: 3, png: Buffer.concat([header, chunk, png.subarray(-12)]) };
}
const languages = ["rus", "eng"] as const;
const tsv =
  "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n5\t1\t1\t1\t1\t1\t0\t0\t1\t1\t95.7\tИтого\n5\t1\t1\t1\t1\t2\t0\t0\t1\t1\t45\t42\n";
const success = `[ "$2 $3 $4" = "stdout -l rus+eng" ] && [ -f "$1" ] && [ "$OMP_THREAD_LIMIT" = 1 ] && [ -z "$HOME$DYLD_INSERT_LIBRARIES" ] || exit 3
printf '%s' '${tsv}'`;
const exe = process.platform === "win32" ? "tesseract.exe" : "tesseract";
function fixture(body = success, target = `${process.platform}-${process.arch}`, name = exe) {
  // Публикуем PID и каталог вместе. При прямой записи тест мог прочитать пустой файл.
  const script = Buffer.from(
    `#!/bin/sh
marker='${marker.replaceAll("'", "'\\''")}'
printf '%s\\n%s' "$$" "$PWD" > "$marker.tmp" && /bin/mv "$marker.tmp" "$marker" || exit 1
${body}
`,
  );
  const files = [
    [name, script.length],
    ["rus.traineddata", 1],
    ["eng.traineddata", 1],
  ];
  const header = JSON.stringify({ format: 1, version: "5.5.0", target, files });
  const blob = Buffer.concat([Buffer.from(`${header}\n`), script, Buffer.from("re")]);
  writeFileSync(packPath, blob);
  const digest = createHash("sha256").update(blob).digest("hex");
  return { enabled: true, packPath, trustedSha256: [digest] };
}

test("disabledNoSpawn: an installed pack stays idle and disabled wins over missing", async () => {
  const options = fixture();
  const provider = createOcrProvider({ ...options, enabled: false });
  await expect(provider.recognize(page, languages, signal)).rejects.toMatchObject({
    code: "disabled",
  });
  rmSync(packPath);
  await expect(provider.recognize(page, languages, signal)).rejects.toMatchObject({
    code: "disabled",
  });
  expect(existsSync(marker)).toBe(false);
});

test("missingPack: no PATH fallback", async () => {
  await expect(
    createOcrProvider({ enabled: true, packPath }).recognize(page, languages, signal),
  ).rejects.toMatchObject({ code: "missing" });
});

test("untrusted, incompatible, and substituted packs never run", async () => {
  const wrong = fixture(success, "other");
  await expect(verifyOcrPack(packPath, wrong.trustedSha256)).rejects.toMatchObject({
    code: "incompatible",
  });
  const traversal = fixture(success, undefined, "../tesseract");
  await expect(verifyOcrPack(packPath, traversal.trustedSha256)).rejects.toMatchObject({
    code: "invalid_pack",
  });
  const options = fixture();
  await expect(verifyOcrPack(packPath)).rejects.toMatchObject({ code: "untrusted" });
  expect(await verifyOcrPack(packPath, options.trustedSha256)).toMatchObject({
    version: "5.5.0",
    sha256: options.trustedSha256[0],
  });
  fixture("exit 8");
  await expect(createOcrProvider(options).recognize(page, languages, signal)).rejects.toMatchObject(
    { code: "untrusted" },
  );
  expect(existsSync(marker)).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "an approved pack behind a symlink is refused",
  async () => {
    const options = fixture();
    const link = join(dir, "link");
    symlinkSync(packPath, link);
    await expect(verifyOcrPack(link, options.trustedSha256)).rejects.toMatchObject({
      code: "invalid_pack",
    });
  },
);

test("reject invalid languages, corrupt, oversized and multi-image inputs before spawn", async () => {
  const provider = createOcrProvider(fixture());
  const huge = Buffer.from(png);
  huge.writeUInt32BE(3000, 16);
  huge.writeUInt32BE(3000, 20);
  huge.writeUInt32BE(Bun.hash.crc32(huge.subarray(12, 29)), 29);
  for (const image of [
    huge,
    Buffer.concat([png, png]),
    png.subarray(1),
    Buffer.from("not a PNG"),
  ]) {
    await expect(
      provider.recognize({ page: 1, png: image }, languages, signal),
    ).rejects.toMatchObject({ code: image === huge ? "limit" : "invalid_page" });
  }
  await expect(provider.recognize(page, [], signal)).rejects.toMatchObject({ code: "languages" });
  expect(existsSync(marker)).toBe(false);
});

test("cacheInvalidated: revision, page, language order and exact pack matter", () => {
  const key = ocrCacheKey("r", 2, languages, "a");
  expect(
    new Set([
      key,
      ocrCacheKey("s", 2, languages, "a"),
      ocrCacheKey("r", 1, languages, "a"),
      ocrCacheKey("r", 2, ["eng", "rus"], "a"),
      ocrCacheKey("r", 2, languages, "b"),
    ]).size,
  ).toBe(5);
});

// The test package uses a system /bin/sh shebang, never cmd or a shell from PATH.
const posix = test.skipIf(process.platform === "win32");
posix("mixedPdf: only the requested raster gets text and word boxes", async () => {
  const provider = createOcrProvider(fixture());
  const result = await provider.recognize(page, languages, signal);
  expect(result).toMatchObject({
    page: 2,
    text: "Итого 42",
    width: 1,
    height: 1,
    lowConfidence: true,
  });
  expect(result.rects[0]).toEqual({
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    text: "Итого",
    confidence: 95.7,
  });
  expect(existsSync(readFileSync(marker, "utf8").split("\n")[1] as string)).toBe(false);
});

posix("workerCrash: error is bounded, no stderr leak, next page succeeds", async () => {
  const bad = createOcrProvider(fixture("echo secret >&2; exit 9"));
  await expect(bad.recognize(page, languages, signal)).rejects.toMatchObject({ code: "worker" });
  expect((await createOcrProvider(fixture()).recognize(page, languages, signal)).text).toBe(
    "Итого 42",
  );
});

posix(
  "cancelLargePage: cancel queued work independently, kill the active worker and clean up",
  async () => {
    const options = fixture("exec /bin/sleep 30");
    const first = new AbortController();
    const running = createOcrProvider(options).recognize(largePage(), languages, first.signal);
    try {
      for (let i = 0; i < 200 && !existsSync(marker); i++) await Bun.sleep(5);
      const [pid, cwd] = readFileSync(marker, "utf8").split("\n");
      expect(processAlive(Number(pid))).toBe(true);
      const second = new AbortController();
      const queued = createOcrProvider(options).recognize(page, languages, second.signal);
      await Bun.sleep(60);
      second.abort();
      await expect(queued).rejects.toMatchObject({ code: "interrupted" });
      expect(readFileSync(marker, "utf8").split("\n")[0]).toBe(pid);
      first.abort();
      await expect(running).rejects.toMatchObject({ code: "interrupted" });
      expect(processAlive(Number(pid))).toBe(false);
      expect(existsSync(cwd as string)).toBe(false);
    } finally {
      first.abort();
      await running.catch(() => {});
    }
  },
);

posix("worker timeout and RSS limits end the process", async () => {
  const options = fixture("exec /bin/sleep 30");
  for (const limits of [{ timeoutMs: 1800 }, { maxRssBytes: 1024 }]) {
    const task = createOcrProvider({ ...options, ...limits }).recognize(page, languages, signal);
    await expect(task).rejects.toMatchObject({ code: limits.timeoutMs ? "timeout" : "memory" });
    if (limits.timeoutMs)
      expect(processAlive(Number(readFileSync(marker, "utf8").split("\n")[0]))).toBe(false);
  }
});

posix("pack builder: deterministic archive, both languages, executable over a chunk", async () => {
  const { buildOcrPack } = await import("../../../scripts/desktop/smoke-ocr.ts");
  const { mkdirSync } = await import("node:fs");
  const root = join(dir, "input");
  mkdirSync(root);
  writeFileSync(join(root, exe), `#!/bin/sh\n#${"x".repeat(300000)}\n${success}\n`);
  writeFileSync(join(root, "eng.traineddata"), "english");
  await expect(buildOcrPack(root, "5.5.0", packPath)).rejects.toThrow();
  writeFileSync(join(root, "rus.traineddata"), "russian");
  const digest = await buildOcrPack(root, "5.5.0", packPath);
  expect(await buildOcrPack(root, "5.5.0", join(dir, "two"))).toBe(digest);
  const provider = createOcrProvider({ enabled: true, packPath, trustedSha256: [digest] });
  expect((await provider.recognize(page, languages, signal)).text).toBe("Итого 42");
});

posix("broken TSV bounds and oversized output fail closed", async () => {
  for (const [body, code] of [
    [`printf '%s' '${tsv.replace("1\t1\t95.7", "2\t1\t95.7")}'`, "worker"],
    ["/bin/dd if=/dev/zero bs=65536 count=40", "limit"],
  ] as const) {
    await expect(
      createOcrProvider(fixture(body)).recognize(page, languages, signal),
    ).rejects.toMatchObject({ code });
  }
});

test("a damaged header returns the same safe error for verification and execution", async () => {
  const options = fixture();
  writeFileSync(packPath, "{\n");
  await expect(verifyOcrPack(packPath, options.trustedSha256)).rejects.toMatchObject({
    code: "invalid_pack",
  });
  await expect(createOcrProvider(options).recognize(page, languages, signal)).rejects.toMatchObject(
    { code: "invalid_pack" },
  );
});

posix("one page cannot change its number while the process is running", async () => {
  const input = { page: 2, png };
  const job = createOcrProvider(fixture()).recognize(input, languages, signal);
  input.page = 9;
  expect((await job).page).toBe(2);
});

posix("the PNG, tessdata and arguments are local even with one language", async () => {
  const options =
    fixture(`[ "$1" = "$TMPDIR/page.png" ] && [ "$4" = "eng" ] && [ "$5" = "--tessdata-dir" ] && [ "$6" = "$TMPDIR" ] && [ -f "$6/eng.traineddata" ] && [ "$9" = "-c" ] && [ "\${10}" = "tessedit_create_tsv=1" ] || exit 3
printf '%s' '${tsv}'`);
  const result = await createOcrProvider(options).recognize(page, ["eng"], signal);
  expect(result.rects.length).toBe(2);
});

test("сетевая папка не проходит проверку до доступа к диску", async () => {
  await expect(verifyOcrPack("//network.invalid/share/ocr")).rejects.toMatchObject({
    code: "invalid_pack",
  });
  await expect(verifyOcrPack("\\\\network.invalid\\share\\ocr")).rejects.toMatchObject({
    code: "invalid_pack",
  });
});
