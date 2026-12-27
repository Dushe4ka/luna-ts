/** Только пользовательские службы. Нет shell, PowerShell, sudo и интерактивных запросов. */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { readTextBounded, runArgv, toAbsPath, userConfigDir } from "@luna/core";
import { writePrivate } from "../config/files.ts";
import { lunaCommand } from "../server/executable.ts";
import { type Env, type Platform, type Registration, ServiceError } from "./state.ts";

export interface Host {
  env: Env;
  platform?: NodeJS.Platform;
  uid?: number;
  run?: typeof runArgv;
}

export interface ManagerStatus {
  available: boolean;
  installed: boolean;
  enabled: boolean;
  active: boolean | null;
  linger: boolean | null;
}

export const fallback =
  "Запустите luna serve под внешним супервизором с постоянным профилем. При закрытии терминала сервер может остановиться.";
const unsupported = `Пользовательская служба недоступна в этой ОС. ${fallback}`;
const unavailable: Record<Platform, string> = {
  linux: `Недоступен systemd --user. Проверьте пользовательский сеанс и D-Bus. ${fallback}`,
  darwin: "Недоступен launchd. Войдите в графический сеанс macOS под владельцем профиля.",
  win32: "Проверьте доступ к планировщику заданий Windows и вход под владельцем профиля.",
};
const conflict = "Имя службы уже занято или её файл изменён. Проверьте регистрацию в ОС.";

const xml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const unitValue = (s: string) => JSON.stringify(s.replaceAll("%", "%%"));

export function systemdUnit(name: string, argv: string[], env: Env) {
  return `[Unit]
Description=Luna CLI ${name}

[Service]
Type=simple
WorkingDirectory=${userConfigDir(env).replaceAll("%", "%%")}
Environment=${unitValue(`HOME=${env.HOME}`)} ${unitValue(`PATH=${env.PATH}`)}
ExecStart=${argv.map((s) => unitValue(s.replaceAll("$", () => "$$"))).join(" ")}
Restart=on-failure
RestartSec=5
UMask=0077

[Install]
WantedBy=default.target
`;
}

export function launchAgent(name: string, argv: string[], env: Env) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${argv.map((s) => `<string>${xml(s)}</string>`).join("")}</array>
<key>WorkingDirectory</key><string>${xml(userConfigDir(env))}</string>
<key>EnvironmentVariables</key><dict>
<key>HOME</key><string>${xml(env.HOME ?? "")}</string>
<key>PATH</key><string>${xml(env.PATH ?? "")}</string>
</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>
`;
}

/** В XML команда и аргументы разделены. SID не зависит от языка ОС или кодовой страницы. */
export function windowsTask(name: string, argv: string[], cwd: string, sid: string) {
  const [exe, ...args] = argv;
  if (!exe || argv.some((s) => /["%\r\n]/.test(s)) || !/^S-1-(?:\d+-)+\d+$/.test(sid)) {
    throw new ServiceError("Проверьте учётную запись Windows и путь к Luna без % и кавычек.");
  }
  const command = args.map((s) => `"${s.replace(/\\+$/, (end) => end + end)}"`).join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>Luna CLI ${name}</Description></RegistrationInfo>
<Triggers><LogonTrigger><UserId>${sid}</UserId></LogonTrigger></Triggers>
<Principals><Principal id="Owner"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings>
<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
<RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
</Settings>
<Actions Context="Owner"><Exec><Command>${xml(exe)}</Command><Arguments>${xml(command)}</Arguments><WorkingDirectory>${xml(cwd)}</WorkingDirectory></Exec></Actions>
</Task>`;
}

export class ServiceManager {
  readonly platform: Platform;
  readonly name: string;
  readonly profile: string;
  readonly file: string;
  private readonly uid: string;
  private readonly tool: string;
  private readonly system32: string;
  private readonly env: Env;

  constructor(private readonly host: Host) {
    const platform = host.platform ?? process.platform;
    if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
      throw new ServiceError(unsupported);
    }
    this.platform = platform;
    this.uid = String(host.uid ?? process.getuid?.() ?? "");
    const { env } = host;
    this.profile = resolve(userConfigDir(env));
    const id = createHash("sha256")
      .update(platform === "win32" ? this.profile.toLowerCase() : this.profile)
      .digest("hex")
      .slice(0, 16);
    this.name =
      platform === "darwin"
        ? `com.luna.cli.${id}`
        : `luna-${id}${platform === "linux" ? ".service" : ""}`;
    this.file =
      platform === "darwin"
        ? join(env.HOME ?? "", "Library", "LaunchAgents", `${this.name}.plist`)
        : join(dirname(this.profile), "systemd", "user", this.name);
    this.system32 = win32.join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32");
    this.tool =
      platform === "linux"
        ? "/usr/bin/systemctl"
        : platform === "darwin"
          ? "/bin/launchctl"
          : win32.join(this.system32, "schtasks.exe");
    this.env = {
      PATH: platform === "win32" ? this.system32 : "/usr/bin:/bin",
      HOME: env.HOME,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
      USERPROFILE: env.USERPROFILE,
      APPDATA: env.APPDATA,
      LOCALAPPDATA: env.LOCALAPPDATA,
      SystemRoot: env.SystemRoot ?? env.SYSTEMROOT,
      TEMP: env.TEMP,
      TMP: env.TMP,
      DBUS_SESSION_BUS_ADDRESS:
        env.DBUS_SESSION_BUS_ADDRESS?.startsWith("unix:") &&
        !env.DBUS_SESSION_BUS_ADDRESS.includes(";")
          ? env.DBUS_SESSION_BUS_ADDRESS
          : undefined,
    };
  }

  get hint() {
    return unavailable[this.platform];
  }
  private get domain() {
    return `gui/${this.uid}`;
  }
  private get target() {
    return `${this.domain}/${this.name}`;
  }

  private async call(args: string[], tool = this.tool) {
    const flags =
      tool === "/usr/bin/systemctl" ? ["--user", "--no-ask-password", "--no-pager"] : [];
    const result = await (this.host.run ?? runArgv)([tool, ...flags, ...args], {
      cwd: toAbsPath(dirname(process.execPath)),
      timeoutMs: 5000,
      env: this.env,
      maxOutput: 32768,
      stderr: "discard",
    });
    return {
      ok: result.exitCode === 0 && !result.timedOut,
      output: result.output.replaceAll("\0", ""),
      unavailable: result.startFailed || result.timedOut,
    };
  }

  private async require(args: string[]) {
    if (!(await this.call(args)).ok) throw new ServiceError(this.hint);
  }

  private ownsFile(): boolean {
    const info = lstatSync(this.file, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isFile()) throw new ServiceError(conflict);
    const text = readTextBounded(this.file, 65536);
    const marker =
      this.platform === "darwin"
        ? `<key>Label</key><string>${this.name}</string>`
        : `Description=Luna CLI ${this.name}\n`;
    if (!text.includes(marker)) throw new ServiceError(conflict);
    return true;
  }

  async inspect(): Promise<ManagerStatus> {
    if (this.platform === "linux") {
      const [unit, linger] = await Promise.all([
        this.call(["show", this.name, "--property=LoadState,ActiveState,UnitFileState"]),
        this.call(["show-user", this.uid, "--property=Linger", "--value"], "/usr/bin/loginctl"),
      ]);
      const value = linger.ok ? linger.output.trim() : "";
      return {
        available: unit.ok || unit.output.includes("LoadState=not-found"),
        installed: this.ownsFile(),
        enabled: /^UnitFileState=enabled$/m.test(unit.output),
        active: /^ActiveState=(active|activating|reloading)$/m.test(unit.output),
        linger: value === "yes" ? true : value === "no" ? false : null,
      };
    }
    if (this.platform === "darwin") {
      const job = await this.call(["print", this.target]);
      const available = job.ok || (await this.call(["print", this.domain])).ok;
      return {
        available,
        installed: this.ownsFile(),
        enabled: job.ok,
        active: job.ok && /state = running/.test(job.output),
        linger: null,
      };
    }
    const task = await this.call(["/Query", "/TN", this.name, "/XML"]);
    if (task.ok && !task.output.includes(`Luna CLI ${this.name}`)) throw new ServiceError(conflict);
    return {
      available: !task.unavailable,
      installed: task.ok,
      active: null,
      enabled: task.ok && !task.output.includes("<Enabled>false</Enabled>"),
      linger: null,
    };
  }

  async enableLinger() {
    if (
      this.platform !== "linux" ||
      !(await this.call(["--no-ask-password", "enable-linger", this.uid], "/usr/bin/loginctl")).ok
    ) {
      throw new ServiceError("Не удалось включить linger. Обратитесь к администратору Linux.");
    }
  }

  async start(status: ManagerStatus) {
    if (this.platform === "win32") {
      if (!status.enabled) await this.require(["/Change", "/TN", this.name, "/Enable"]);
      await this.require(["/Run", "/TN", this.name]);
    } else if (this.platform === "linux") {
      await this.require(["enable", "--now", this.file]);
    } else if (status.enabled) {
      await this.require(["kickstart", this.target]);
    } else {
      await this.require(["enable", this.target]);
      await this.require(["bootstrap", this.domain, this.file]);
    }
  }

  async install(entry: Registration, loaded: boolean) {
    const argv = lunaCommand("serve", "--service", this.profile);
    if (this.platform === "win32") {
      const owner = await this.call(
        ["/user", "/fo", "csv", "/nh"],
        win32.join(this.system32, "whoami.exe"),
      );
      const sid = owner.output.match(/S-1-(?:\d+-)+\d+/)?.[0];
      if (!owner.ok || !sid) throw new ServiceError(this.hint);
      const file = join(this.profile, `task-${randomUUID()}.xml`);
      const content = windowsTask(this.name, argv, this.profile, sid);
      writeFileSync(file, Buffer.from(`\uFEFF${content}`, "utf16le"), { flag: "wx", mode: 0o600 });
      try {
        await this.require(["/Create", "/TN", this.name, "/XML", file, "/F"]);
      } finally {
        rmSync(file, { force: true });
      }
      await this.require(["/Run", "/TN", this.name]);
      return;
    }
    this.ownsFile();
    if (this.platform === "linux") {
      writePrivate(this.file, systemdUnit(this.name, argv, entry.env));
      await this.require(["daemon-reload"]);
      await this.require(["enable", "--now", this.file]);
    } else {
      if (loaded) await this.require(["bootout", this.target]);
      writePrivate(this.file, launchAgent(this.name, argv, entry.env));
      await this.require(["enable", this.target]);
      await this.require(["bootstrap", this.domain, this.file]);
    }
  }

  async stop(status: ManagerStatus, remove: boolean, running: boolean) {
    if (!status.installed) {
      if (running || status.active) throw new ServiceError(this.hint);
      return;
    }
    if (this.platform === "win32") {
      await this.require(["/Change", "/TN", this.name, "/Disable"]);
      // /Disable запрещает новые запуски, но процесс уже мог стартовать до server.json.
      await this.require(["/End", "/TN", this.name]);
      if (remove) await this.require(["/Delete", "/TN", this.name, "/F"]);
      return;
    }
    if (this.platform === "linux") {
      if (status.enabled || status.active || running)
        await this.require(["disable", "--now", this.name]);
    } else {
      if (status.enabled) await this.require(["bootout", this.target]);
      if (!remove) await this.require(["disable", this.target]);
    }
    if (remove && this.ownsFile()) {
      rmSync(this.file);
      if (this.platform === "linux") await this.require(["daemon-reload"]);
    }
  }
}
