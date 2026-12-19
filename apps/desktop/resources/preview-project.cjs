// Одноразовый Electron utilityProcess. В main этот файл не импортируется.
const { lstat, readFile, readdir, realpath } = require("node:fs/promises");
const { isAbsolute, join, relative, sep } = require("node:path");
const { pathToFileURL } = require("node:url");

const LARGE = Symbol("large");
const MISSING = Symbol("missing");
const PUBLIC =
  /\.(?:html?|css|m?js|json|webmanifest|wasm|svg|png|jpe?g|avif|gif|ico|webp|woff2?|ttf|otf|mp3|wav|ogg|mp4|webm|txt|csv|pdf)$/i;

async function publicFiles(dir, prefix, add) {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const name = item.name;
    if (
      name.startsWith(".") ||
      name === "node_modules" ||
      item.isSymbolicLink() ||
      /[\\:?#\p{Cc}]/u.test(name)
    )
      continue;
    const path = join(dir, name);
    if (item.isDirectory()) await publicFiles(path, `${prefix}${name}/`, add);
    else if (item.isFile() && PUBLIC.test(name)) {
      const info = await lstat(path);
      if (!info.isFile()) continue;
      if (info.size > 32 * 1024 * 1024) throw LARGE;
      add(prefix + name, await readFile(path));
    }
  }
}

// Vite и его зависимости — исполняемый код доверенного проекта.
// Отключаем автообнаружение vite.config, postcss.config и .env.
async function buildProject(directory) {
  const root = await realpath(directory);
  const entry = join(root, "node_modules", "vite", "dist", "node", "index.js");
  if (!(await lstat(entry).catch(() => null))?.isFile()) throw MISSING;
  if (!(await lstat(join(root, "index.html"))).isFile()) throw new Error();
  const files = new Map();
  let total = 0;
  const add = (name, data) => {
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    total += bytes.byteLength - (files.get(name)?.byteLength ?? 0);
    if (total > 32 * 1024 * 1024 || (files.size >= 2048 && !files.has(name))) throw LARGE;
    // Не переносить посторонние байты из общего пула Buffer через IPC.
    files.set(name, new Uint8Array(bytes));
  };
  const dir = join(root, "public");
  const hasPublic = (await lstat(dir).catch(() => null))?.isDirectory() === true;
  if (hasPublic) await publicFiles(dir, "", add);
  const vite = await import(pathToFileURL(entry).href);
  const result = await vite.build({
    root,
    base: "./",
    configFile: false,
    envFile: false,
    envDir: false,
    envPrefix: [],
    logLevel: "silent",
    clearScreen: false,
    publicDir: hasPublic ? dir : false,
    css: { postcss: { plugins: [] }, preprocessorMaxWorkers: 0 },
    ...(Number.parseInt(vite.version, 10) >= 8
      ? { oxc: { jsx: { runtime: "automatic" } } }
      : { esbuild: { jsx: "automatic" } }),
    plugins: [
      {
        name: "luna-preview-inputs",
        enforce: "pre",
        async load(id) {
          const path = id.split("?", 1)[0];
          if (!isAbsolute(path)) return null;
          // Bun и pnpm раскрывают ссылки на зависимости в node_modules рабочей области.
          const resolved = await realpath(path);
          const rel = relative(root, resolved);
          const parts = rel.split(sep);
          // Разрешаем hoisted-зависимости только у предков рабочего каталога.
          const first = parts.findIndex((part) => part !== "..");
          const dependency = parts[first] === "node_modules";
          if (isAbsolute(rel) || (!dependency && parts.some((part) => part.startsWith("."))))
            throw new Error();
          if (parts.at(-1).startsWith(".")) throw new Error();
          return null;
        },
      },
    ],
    build: {
      write: false,
      emptyOutDir: false,
      copyPublicDir: false,
      watch: null,
      sourcemap: false,
      minify: false,
      reportCompressedSize: false,
      assetsInlineLimit: 0,
    },
  });
  for (const bundle of Array.isArray(result) ? result : [result]) {
    for (const file of bundle.output)
      add(file.fileName, file.type === "chunk" ? file.code : file.source);
  }
  return [...files];
}

const port = process.parentPort;
if (port) {
  // Не наследуем даже переменные, добавленные загрузчиком процесса.
  for (const name of Object.keys(process.env)) delete process.env[name];
  const startup = setTimeout(() => process.exit(1), 10000);
  port.once("message", async ({ data: { root, parent } }) => {
    clearTimeout(startup);
    // Резерв при аварии родителя, включая Windows, где ppid может не измениться.
    setInterval(() => {
      try {
        process.kill(parent, 0);
      } catch {
        process.exit(1);
      }
    }, 1000);
    try {
      port.postMessage(await buildProject(root));
    } catch (error) {
      port.postMessage(error === LARGE ? "large" : error === MISSING ? "missing" : "failed");
    }
    // Обычно родитель завершает процесс сразу после получения результата.
    setTimeout(() => process.exit(0), 5000);
  });
} else {
  module.exports = { buildProject };
}
