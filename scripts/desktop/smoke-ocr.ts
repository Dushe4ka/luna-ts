/** Автономная сборка и проверка отдельного комплекта. Не устанавливает его в Luna. */
import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createOcrProvider,
  OCR_MAX_PACK_BYTES,
  OCR_MAX_PNG_BYTES,
  type OcrLanguage,
  verifyOcrPack,
} from "../../apps/luna/src/materials/ocr/provider.ts";

/** Вход — чистый каталог предварительно проверенных бинарных файлов для текущей ОС. */
export async function buildOcrPack(root: string, version: string, out: string) {
  const files: [string, number][] = [];
  let size = 0;
  for (const name of (await readdir(root)).sort()) {
    const stat = await lstat(join(root, name));
    if (!stat.isFile() || stat.size === 0) throw new Error("Ожидаются непустые файлы без ссылок");
    size += stat.size;
    if (size > OCR_MAX_PACK_BYTES || files.length >= 80)
      throw new Error("Слишком большой комплект");
    files.push([name, stat.size]);
  }
  const target = `${process.platform}-${process.arch}`;
  const header = `${JSON.stringify({ format: version === "vision-1" ? 2 : 1, version, target, files })}\n`;
  const hash = createHash("sha256");
  const archive = await open(out, "wx", 0o600);
  try {
    try {
      hash.update(header);
      await archive.writeFile(header);
      for (const [name] of files) {
        const data = await readFile(join(root, name));
        hash.update(data);
        await archive.writeFile(data);
      }
    } finally {
      await archive.close();
    }
    const digest = hash.digest("hex");
    await verifyOcrPack(out, [digest]);
    return digest;
  } catch (error) {
    await rm(out, { force: true });
    throw error;
  }
}

const cases: [string, OcrLanguage[], number][] = [
  ["ru", ["rus"], 1],
  ["en", ["eng"], 1],
  ["mixed", ["rus", "eng"], 2],
  ["large", ["rus", "eng"], 1],
];

async function smoke(packPath: string, digest: string, root: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Нужна доверенная SHA-256");
  const trustedSha256 = [digest];
  console.log(await verifyOcrPack(packPath, trustedSha256));
  let failed = false;
  for (const [name, languages, page] of cases) {
    const path = join(root, `${name}.png`);
    if ((await lstat(path)).size > OCR_MAX_PNG_BYTES) throw new Error("Слишком большой PNG");
    const png = await readFile(path);
    const usage = { peakRssBytes: 0, cpuMs: undefined as number | undefined };
    const provider = createOcrProvider({
      enabled: true,
      packPath,
      trustedSha256,
      onUsage: (sample) => Object.assign(usage, sample),
    });
    const start = performance.now();
    let last = start;
    let lagMs = 0;
    function tick() {
      const now = performance.now();
      lagMs = Math.max(lagMs, now - last - 10);
      last = now;
    }
    const timer = setInterval(tick, 10);
    try {
      const result = await provider.recognize(
        { page, png },
        languages,
        new AbortController().signal,
      );
      tick();
      const checks = ["42", "12.03.2026", "8200"].map((token) =>
        result.text.split(/\s+/).includes(token),
      );
      const scriptOK =
        (!languages.includes("rus") || /[а-яё]/i.test(result.text)) &&
        (!languages.includes("eng") || /[a-z]/i.test(result.text));
      console.log(
        JSON.stringify({
          name,
          page: result.page,
          width: result.width,
          height: result.height,
          checks,
          scriptOK,
          regions: result.rects.length,
          lowConfidence: result.lowConfidence,
          elapsedMs: Math.round(last - start),
          lagMs: Math.round(lagMs),
          ...usage,
        }),
      );
      if (!checks.every(Boolean) || !scriptOK || !result.rects.length) failed = true;
    } finally {
      clearInterval(timer);
    }
  }
  if (failed) throw new Error("Сверьте языки, числа и даты на контрольных сканах");
}

if (import.meta.main) {
  const [mode, source, param, dest] = process.argv.slice(2);
  if (!source || !param || !dest || !(mode === "pack" || mode === "smoke")) {
    throw new Error(
      "pack <каталог> <5.x.y|vision-1> <файл.lunaocr> | smoke <файл.lunaocr> <SHA-256> <каталог PNG>",
    );
  }
  if (mode === "pack") console.log(await buildOcrPack(resolve(source), param, resolve(dest)));
  else await smoke(resolve(source), param, resolve(dest));
}
