/** На какой ОС проверяются правила. Явный параметр вместо глобального флага. */
export interface PolicyPlatform {
  /** Windows-правила разбора: имена программ без `.exe`, `\\` как разделитель, runners. */
  readonly windows: boolean;
  /** `fnmatch` без учёта регистра (Python: `os.path.normcase` реальной ОС). */
  readonly globIgnoresCase?: boolean;
}

export const globIgnoresCase = (p: PolicyPlatform): boolean =>
  p.globIgnoresCase ?? process.platform === "win32";

export const DEFAULT_PLATFORM: PolicyPlatform = Object.freeze({
  windows: process.platform === "win32",
});
