/** Один установленный скил (Python `SkillInfo`); задача 6 дополняет модуль. */
export interface SkillInfo {
  readonly name: string;
  readonly description: string;
  /** Каталог скила с `SKILL.md`. */
  readonly path: string;
  readonly scope: string;
}
