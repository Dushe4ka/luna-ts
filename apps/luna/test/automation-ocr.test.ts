import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AutomationLease, EventLog, IMAGE_LIMIT, toAbsPath } from "@luna/core";
import type { AutomationNode } from "@luna/protocol";
import type { ServerState } from "../src/server/app.ts";
import {
  AutomationWorkspace,
  fileActions,
  fileChanges,
  filePermissions,
} from "../src/server/automation/workspace.ts";
import { OcrService } from "../src/server/ocr.ts";
import { cleanup, makeEnv } from "./support/server.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const script = Buffer.from(
  "#!/bin/sh\nprintf 'level\\tpage_num\\tx\\n5\\t1\\t1\\t1\\t1\\t1\\t0\\t0\\t1\\t1\\t98\\tИтого\\n'\n",
);
const header = JSON.stringify({
  format: 1,
  version: "5.5.1",
  target: `${process.platform}-${process.arch}`,
  files: [
    [process.platform === "win32" ? "tesseract.exe" : "tesseract", script.length],
    ["rus.traineddata", 1],
    ["eng.traineddata", 1],
  ],
});
const pack = Buffer.concat([Buffer.from(`${header}\n`), script, Buffer.from("re")]);
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const node: AutomationNode = {
  type: "ocr",
  nodeId: "scan",
  version: 1,
  inputs: {},
  config: { path: "scan.png" },
};
const permission = { kind: "read" as const, resource: "scan.png" };
const permissions = [permission];
let root: ReturnType<typeof makeEnv>,
  log: EventLog,
  ocr: OcrService,
  workspace: AutomationWorkspace,
  lease: AutomationLease,
  revoked: boolean;
beforeEach(() => {
  permission.resource = "scan.png";
  root = makeEnv();
  log = new EventLog(":memory:");
  const workdir = toAbsPath(root.tmp);
  const sessionId = log.create(workdir);
  writeFileSync(join(workdir, "scan.png"), png);
  ocr = new OcrService(log, root.env, {
    trustedSha256: [digest(pack)],
    renderPdf: async (_bytes: Buffer, page: number) => {
      expect(page).toBe(1);
      return png;
    },
  });
  revoked = false;
  const run = { sessionId, automationId: "auto", version: 1 };
  const grant = { ...run, id: "grant", revision: 1, projectId: digest(workdir), permissions };
  lease = {
    run,
    step: { stepId: "step", attempt: 1, input: { id: "item", fields: {} } },
  } as AutomationLease;
  workspace = new AutomationWorkspace({
    env: root.env,
    ocr,
    log: {
      info: () => log.info(sessionId),
      automations: () => ({ grant: () => (revoked ? null : grant) }),
      ocrStore: () => log.ocrStore(),
    },
    reviewing: new Set(),
    runtimes: { peek: () => undefined },
  } as unknown as ServerState);
});
afterEach(async () => {
  await ocr.stop();
  log.close();
  cleanup(root.tmp);
});
async function enable() {
  await ocr.change(new Request("http://local.test", { method: "POST", body: pack }), "install");
  await ocr.change(new Request("http://local.test"), {
    enabled: true,
    languages: ["rus", "eng"],
    save: false,
  });
}
function run(inputs: Record<string, string | number> = {}, signal = new AbortController().signal) {
  return workspace.apply(lease, node, inputs, signal);
}
test("OCR регистрируется только на чтение опубликованного пути", async () => {
  expect(fileActions.has("ocr")).toBe(true);
  expect(fileChanges.has("ocr")).toBe(false);
  expect(filePermissions(node)).toEqual(permissions);
  await expect(run({ path: "other.png" })).rejects.toThrow("invalid_path");
  revoked = true;
  await expect(run()).rejects.toThrow("grant_revoked");
});
test("без согласия OCR не читает даже отсутствующий файл", async () => {
  unlinkSync(join(root.tmp, "scan.png"));
  await expect(run()).resolves.toMatchObject({ failure: { code: "ocr_disabled" } });
});
test("OCR проверяет страницу, размер изображения и отмену", async () => {
  await enable();
  await expect(run({ page: 2 })).resolves.toMatchObject({ failure: { code: "invalid_input" } });
  writeFileSync(join(root.tmp, "scan.png"), Buffer.alloc(IMAGE_LIMIT + 1));
  await expect(run()).resolves.toMatchObject({ failure: { code: "limit" } });
  const controller = new AbortController();
  controller.abort();
  await expect(run({}, controller.signal)).resolves.toMatchObject({ status: "cancelled" });
});
test.skipIf(process.platform === "win32")(
  "локальный пакет получает снимок Workspace и возвращает текст",
  async () => {
    await enable();
    await expect(run()).resolves.toMatchObject({
      status: "succeeded",
      result: { text: "Итого" },
      changes: [],
    });
  },
);

test("отзыв доступа после начала чтения закрывает OCR", async () => {
  await enable();
  const pending = run();
  revoked = true;
  await expect(pending).resolves.toMatchObject({ failure: { code: "revoked" } });
});
test("включённый OCR без комплекта не пытается его загрузить", async () => {
  log.ocrStore().configure({ enabled: true, languages: ["rus"], save: false });
  await expect(run()).resolves.toMatchObject({ failure: { code: "ocr_unavailable" } });
});
test.skipIf(process.platform === "win32")(
  "PDF передаёт только существующую страницу локальному растеризатору",
  async () => {
    await enable();
    const path = "scan.pdf";
    permission.resource = path;
    writeFileSync(
      join(root.tmp, path),
      readFileSync(join(import.meta.dir, "fixtures/materials/no-text.pdf")),
    );
    const pdf = { ...node, config: { path } };
    const apply = (page: number) =>
      workspace.apply(lease, pdf, { page }, new AbortController().signal);
    await expect(apply(99)).resolves.toMatchObject({ failure: { code: "invalid_input" } });
    await expect(apply(1)).resolves.toMatchObject({
      status: "succeeded",
      result: { text: "Итого" },
    });
  },
);
