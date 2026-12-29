import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { toAbsPath } from "@luna/core";
import { assistantMessage } from "@luna/protocol";
import { shutdown } from "../../luna/src/server/app.ts";
import { cleanup, makeApp, makeEnv } from "../../luna/test/support/server.ts";
import { projectDocuments } from "../src/main/documents.ts";
import { sourcePreviewPath } from "../src/shared/documents.ts";

const revision = createHash("sha256").update("18%").digest("hex");
let dispose: () => Promise<void>;
afterEach(() => dispose());

function preview(path: string) {
  const fixture = makeEnv();
  const root = realpathSync(fixture.tmp);
  let trusted = true;
  const app = makeApp(fixture.env, { trustCheck: () => trusted });
  const client = new LunaClient({
    baseUrl: "http://local.test",
    token: "t",
    fetch: async (url, init) => app.request(url, init),
  });
  dispose = async () => {
    await client.close();
    await shutdown(app);
    cleanup(fixture.tmp);
  };
  const id = app.state.log.create(toAbsPath(root));
  const sourceId = crypto.randomUUID();
  writeFileSync(join(root, path), "18%");
  const ref = {
    sessionId: id,
    turnId: "turn",
    displayName: path,
    origin: { kind: "project", path },
    locator: { kind: "lines", start: 1, end: 1 },
    revision,
    fragmentHash: revision,
  };
  app.state.log.append(id, "turn_started", { turn_id: "turn" });
  app.state.log.append(id, "assistant", {
    message: assistantMessage([{ type: "text", text: "18% [S1]" }]),
    sources: [{ sourceId, ref }],
  });
  let revoke = false;
  const docs = projectDocuments({
    session: async (session, key) => {
      if (!key) return { workdir: root };
      const folder = await client.projectSourceSession(session, key);
      if (revoke) trusted = false;
      return folder;
    },
    openPath: async () => "",
    showItemInFolder: () => {},
  });
  const input = sourcePreviewPath(path, revision);
  return {
    id,
    input,
    docs,
    root,
    log: app.state.log,
    revokeAfterCheck: () => {
      revoke = true;
    },
    resolve: () => client.resolveSource(id, sourceId),
  };
}

test("запрет read_file после открытия блокирует следующую порцию источника", async () => {
  const { id, input, docs, root, resolve } = preview("sales.txt");
  expect((await resolve()).status).toBe("current");
  expect(await docs.projectPreviewInfo(id, input)).toEqual({ size: 3, version: revision });
  const read = () => docs.readProjectRange(id, input, revision, 0, 1);
  expect(await read()).toEqual(Uint8Array.of(49));
  mkdirSync(join(root, ".luna"));
  writeFileSync(
    join(root, ".luna", "permissions.toml"),
    '[permissions]\ndeny = ["read_file:*.txt"]\n',
  );
  expect(await read()).toBeNull();
  expect(await resolve()).toEqual({ status: "denied" });
  expect(await read()).toBeNull();
  expect(await docs.projectPreviewInfo(id, input)).toBeNull();
});

test.skipIf(process.platform === "win32")("0755 разрешён только для чтения исходника", async () => {
  const { id, input, docs, root, resolve } = preview("build.sh");
  chmodSync(join(root, "build.sh"), 0o755);
  expect((await resolve()).status).toBe("current");
  expect(await docs.projectPreviewInfo(id, input)).toEqual({ size: 3, version: revision });
  expect(await docs.readProjectRange(id, input, revision, 0, 1)).toEqual(Uint8Array.of(49));
  expect(await docs.projectPreviewInfo(id, "build.sh")).toBeNull();
  expect(await docs.openDocument(id, "build.sh", "open")).toBe(false);
  expect(await docs.openDocument(id, input, "open")).toBe(false);
});

test("ключ привязан к разрешённому пути и видимому ходу, обычный D6 независим", async () => {
  const { id, input, docs, root, log, resolve } = preview("report.txt");
  const other = "copy.txt";
  writeFileSync(join(root, other), "18%");
  expect(await docs.projectPreviewInfo(id, input)).toBeNull();
  expect((await resolve()).status).toBe("current");
  expect(await docs.projectPreviewInfo(id, sourcePreviewPath(other, revision))).toBeNull();
  expect(await docs.projectPreviewInfo(id, input)).toEqual({ size: 3, version: revision });
  log.append(id, "rewound", { turn_id: "turn" });
  expect(await docs.readProjectRange(id, input, revision, 0, 1)).toBeNull();
  expect(await docs.readProjectPreview(id, "report.txt")).toEqual(Uint8Array.of(49, 56, 37));
});

test("у изменённого файла выдаём только проверенную новую версию", async () => {
  const { id, docs, root, resolve } = preview("report.txt");
  writeFileSync(join(root, "report.txt"), "12%");
  const result = await resolve();
  if (result.status !== "changed") throw Error("Ожидалась новая версия");
  const input = sourcePreviewPath("report.txt", result.revision);
  expect(await docs.projectPreviewInfo(id, input)).toEqual({ size: 3, version: result.revision });
  expect(await docs.readProjectRange(id, input, result.revision, 1, 1)).toEqual(Uint8Array.of(50));
}, 15000);

test("отзыв доверия между проверками не выпускает уже прочитанные байты", async () => {
  const { id, docs, input, resolve, revokeAfterCheck } = preview("report.txt");
  expect((await resolve()).status).toBe("current");
  expect(await docs.projectPreviewInfo(id, input)).toEqual({ size: 3, version: revision });
  revokeAfterCheck();
  expect(await docs.readProjectRange(id, input, revision, 0, 1)).toBeNull();
});
