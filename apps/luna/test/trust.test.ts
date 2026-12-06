import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectIndex, toAbsPath } from "@luna/core";
import { LunaConfigError } from "../src/config/credentials.ts";
import { dbPath } from "../src/store.ts";
import { isTrusted, trustedBy } from "../src/trust.ts";

type Env = Record<string, string | undefined>;

let tmp: string;
let env: Env;
let project: string;

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "доверие-")));
  const home = join(tmp, "home");
  env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".state"),
    LUNA_DB: join(home, "luna.db"),
  };
  project = join(tmp, "проект с пробелом");
  mkdirSync(project);
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const trust = (path: string) => {
  const index = new ProjectIndex(dbPath(env));
  try {
    index.trust(toAbsPath(path));
  } finally {
    index.close();
  }
};

describe("isTrusted", () => {
  test("a trusted folder", () => {
    trust(project);
    expect(isTrusted(project, env)).toBe(true);
  });

  test("an untrusted folder", () => {
    trust(tmp);
    expect(isTrusted(project, env)).toBe(false);
  });

  test("a database that cannot be opened is a config error", () => {
    const db = join(tmp, "db-dir");
    mkdirSync(db);
    env.LUNA_DB = db;
    expect(() => isTrusted(project, env)).toThrow(LunaConfigError);
    expect(() => isTrusted(project, env)).toThrow(`cannot check folder trust (${db}): `);
  });
});

describe("trustedBy", () => {
  test("checks the folder through a long-lived index", () => {
    trust(project);
    const index = new ProjectIndex(dbPath(env), { readonly: true });
    try {
      expect(trustedBy(index, project)).toBe(true);
      expect(trustedBy(index, tmp)).toBe(false);
    } finally {
      index.close();
    }
  });

  test("a closed index or a bad path is not trusted", () => {
    trust(project);
    const index = new ProjectIndex(dbPath(env), { readonly: true });
    expect(trustedBy(index, "relative/path")).toBe(false);
    index.close();
    expect(trustedBy(index, project)).toBe(false);
  });
});
