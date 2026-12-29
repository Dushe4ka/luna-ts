import { createHash } from "node:crypto";
import { assertTarget, userConfigDir, userStateDir } from "@luna/core";
import { userOffline } from "../../config/config.ts";
import { piEdition } from "../../extensions/pi-pack.ts";
import {
  allowsConfiguredServers,
  hasModelPolicy,
  resolvePluginPolicy,
} from "../../plugins/policy.ts";
import { dbPath } from "../../store.ts";

/** Только доверенный запускатель, до чтения настроек проекта. */
export interface Installation {
  env: Record<string, string | undefined>;
  localOnly?: boolean;
  offline?: boolean;
}

/** Снимок из серверного реестра подключений. Классификация сети не приходит из графа. */
export interface Connection {
  id: string;
  revision: string;
  network: "local" | "internal" | "public";
  purpose: Parameters<typeof assertTarget>[1];
  url: string;
}

export interface AutomationEnvironment {
  readonly localOnly: boolean;
  readonly telegram: boolean;
  readonly publicNetwork?: boolean;
  readonly policyFingerprint: string;
  readonly profileFingerprint: string;
  /** Вызывается и для каждого следующего адреса, в том числе при перенаправлении. */
  allows(connection: Connection): boolean;
}

const fingerprint = (values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");

function networkPolicy(input: Installation) {
  const { env } = input;
  const offline = input.offline === true || userOffline(env);
  const configured = allowsConfiguredServers(env);
  // Локальный потолок установки переживает переключение пользовательского offline.
  const policy = resolvePluginPolicy({ env, offline: false });
  const managed = hasModelPolicy(env);
  const localOnly = input.localOnly === true || (policy.mode === "local" && !configured);
  const telegram = !localOnly && !offline && policy.mode === "online" && !policy.targets;
  return { offline, configured, policy, localOnly, telegram, managed };
}

function permits(
  { policy, localOnly, offline, configured, managed }: ReturnType<typeof networkPolicy>,
  { id, revision, url, purpose, network }: Connection,
) {
  if (!id || !revision) return false;
  try {
    if (network === "local") {
      assertTarget({ mode: "local" }, purpose, url);
      return true;
    }
    if (localOnly || (network !== "internal" && network !== "public")) return false;
    if (offline && managed && !configured) return false;
    if (network === "public" && (offline || policy.mode !== "online")) return false;
    // Исключение закрытой поставки касается лишь явно настроенного сервера.
    if (configured && network === "internal" && (purpose === "model" || purpose === "mcp"))
      assertTarget({ mode: "intranet", targets: { [purpose]: [url] } }, purpose, url);
    else assertTarget(policy, purpose, url);
    return true;
  } catch {
    return false;
  }
}

export function resolveEnvironment(input: Installation): AutomationEnvironment {
  const { env } = input;
  const snapshot = networkPolicy(input);
  return {
    localOnly: snapshot.localOnly,
    get publicNetwork() {
      const enabled = (p: ReturnType<typeof networkPolicy>) =>
        !p.localOnly && !p.offline && p.policy.mode === "online";
      return enabled(snapshot) && enabled(networkPolicy(input));
    },
    get telegram() {
      return snapshot.telegram && networkPolicy(input).telegram;
    },
    profileFingerprint: fingerprint([
      userConfigDir(env),
      dbPath(env),
      userStateDir(env),
      env.LUNA_PERSONAL_DIR,
    ]),
    policyFingerprint: fingerprint([
      1,
      piEdition(),
      env.LUNA_PLUGIN_MODE,
      env.LUNA_PLUGIN_POLICY_FILE,
      snapshot,
    ]),
    allows(connection) {
      return permits(snapshot, connection) && permits(networkPolicy(input), connection);
    },
  };
}
