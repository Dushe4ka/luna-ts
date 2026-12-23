import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  assertTarget,
  LocalSandbox,
  McpManager,
  newToolState,
  type PluginPolicy,
  readTextBounded,
  toAbsPath,
  userConfigDir,
  Workspace,
} from "@luna/core";
import {
  ServiceProfile,
  type ServiceRequest,
  type ServiceState,
  sameService,
} from "@luna/protocol";

import { withFileLock, writePrivate } from "../config/files.ts";
import {
  allowsConfiguredServers,
  configuredServiceSpec,
  resolvePluginPolicy,
} from "../plugins/policy.ts";
import type { Service } from "./pi-pack.ts";
import { protect, unprotect } from "./secret-win32.ts";
import { setEnabled } from "./switches.ts";

type Env = Record<string, string | undefined>;
type Profile = ServiceProfile;
type Pack = { root: string; service: Service };
export class ServiceError extends Error {}
const file = (env: Env, service: Service) => join(userConfigDir(env), `${service.name}.dpapi`);
export function hasProfile(env: Env, service: Service) {
  return existsSync(file(env, service));
}

function serverSpec(pack: Pack, data: Profile) {
  const { prefix } = pack.service;
  // Не подмешиваем старую сессию или переменные другого способа входа.
  const fields: Env = {
    BASE_URL: data.url,
    VERIFY_SSL: String(data.verify),
    TIMEOUT: String(data.timeout),
    SESSION_FILE: "",
  };
  if (data.verify && data.ca) fields.CA_BUNDLE = data.ca;
  if (data.auth === "password") {
    fields.USER = data.user;
    fields.PASSWORD = data.secret;
  }
  if (data.auth === "token") fields.TOKEN = data.secret;
  if (data.auth === "cookie") fields.COOKIE = data.secret;
  return configuredServiceSpec(
    pack.root,
    pack.service,
    Object.fromEntries(Object.entries(fields).map(([k, v]) => [prefix + k, v])),
  );
}

async function probe(
  pack: Pack,
  env: Env,
  data: Profile,
  signal: AbortSignal,
  policy: PluginPolicy,
) {
  const { name, ping } = pack.service;
  const manager = new McpManager(
    { [name]: serverSpec(pack, data) },
    {
      policy,
      cwd: toAbsPath(pack.root),
      env,
      onWarn: () => {},
      connectTimeoutMs: 18000,
      callTimeoutMs: 25000,
    },
  );
  try {
    const tools = await manager.start();
    const tool = tools.find((t) => t.name === `${name}_${ping}`);
    if (!tool) throw new ServiceError("service_start");
    const result = await tool.invoke(
      {
        workspace: new Workspace(toAbsPath(pack.root)),
        signal,
        sessionId: "service-test",
        callId: "ping",
        state: newToolState(),
        sandbox: new LocalSandbox(),
        emit: () => {},
      },
      {},
    );
    const text = result.content.map((v) => (v.type === "text" ? v.text : "")).join("");
    if (result.isError || !text.trim() || /^\s*["']?<(?:html|!doctype)/i.test(text)) {
      if (/certificate|cert_verify|SSL|TLS/i.test(text)) throw new ServiceError("service_tls");
      if (/401|403|авторизац|аутентификац|логин|пароль|redirect|редирект/i.test(text))
        throw new ServiceError("service_auth");
      throw new ServiceError("service_failed");
    }
  } finally {
    await manager.close();
  }
}

export function serviceProfile(
  pack: Pack,
  env: Env,
  crypto = { protect, unprotect },
  check = probe,
) {
  const { service } = pack;
  const path = file(env, service);
  function read() {
    const saved = hasProfile(env, service);
    const raw = saved ? readTextBounded(path, 256 * 1024) : "";
    let unreadable = false;
    let data: Profile = {
      url: service.url,
      auth: "password",
      user: "",
      verify: true,
      ca: "",
      timeout: 120,
      secret: "",
    };
    if (saved)
      try {
        data = ServiceProfile.parse(JSON.parse(crypto.unprotect(raw)));
      } catch {
        unreadable = true;
      }
    const { secret, ...fields } = data;
    const state: ServiceState = {
      ...fields,
      saved,
      unreadable,
      hasSecret: !!secret,
      revision: createHash("sha256").update(raw).digest("hex"),
    };
    return { state, data };
  }
  function prepare(
    op: Exclude<ServiceRequest, { action: "clear" | "read" }>,
    current: ReturnType<typeof read>,
  ): Profile {
    const { action, revision, secret, ...fields } = op;
    if (revision !== current.state.revision) throw new ServiceError("service_conflict");
    const next =
      fields.auth === "none"
        ? ""
        : secret || (sameService(fields, current.data) ? current.data.secret : "");
    if ((fields.auth !== "none" && !next.trim()) || (fields.auth === "password" && !fields.user))
      throw new ServiceError("service_credentials");
    return { ...fields, secret: next };
  }
  return {
    spec: () => {
      const current = read();
      if (!current.state.saved || current.state.unreadable)
        throw new ServiceError("service_unavailable");
      return serverSpec(pack, current.data);
    },
    async run(op: ServiceRequest, workdir: string, signal: AbortSignal, effective?: PluginPolicy) {
      if (op.action === "read") return read().state;
      if (op.action === "test") {
        const current = read();
        const data = prepare(op, current);
        const policy = effective ?? resolvePluginPolicy({ env, offline: false });
        if (!allowsConfiguredServers(env, pack.root)) assertTarget(policy, "mcp", data.url);
        signal.throwIfAborted();
        await check(pack, env, data, signal, policy);
        return current.state;
      }
      return withFileLock(`${path}.lock`, () => {
        const current = read();
        if (current.state.revision !== op.revision) throw new ServiceError("service_conflict");
        const key = { scope: "builtin", kind: "mcp", name: service.name } as const;
        if (op.action === "clear") {
          setEnabled(workdir, env, key, false);
          rmSync(path, { force: true });
        } else {
          const value = crypto.protect(JSON.stringify(prepare(op, current)));
          writePrivate(path, value);
          setEnabled(workdir, env, key, true);
        }
        return read().state;
      });
    },
  };
}
