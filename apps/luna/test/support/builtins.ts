import { builtinSkills } from "../../src/extensions/builtin-skills.ts";
import { builtinMcp } from "../../src/extensions/builtins.ts";

const skill = {
  name: "sample-skill",
  title: "Пример скила",
  description: "Тестовый скил",
  body: "Сверь значения в таблице.",
  path: "skills/sample-skill",
};
const server = { name: "sample-mcp", title: "Пример MCP", description: "Тестовый сервер" };

/** Подменяем содержимое массивов, сохраняя ссылки в импортировавших их модулях. */
export async function withBuiltins(
  run: (sampleSkill: typeof skill, sampleServer: typeof server) => Promise<void>,
) {
  const skills = builtinSkills.splice(0, builtinSkills.length, skill);
  const servers = builtinMcp.splice(0, builtinMcp.length, server);
  try {
    await run(skill, server);
  } finally {
    builtinSkills.splice(0, builtinSkills.length, ...skills);
    builtinMcp.splice(0, builtinMcp.length, ...servers);
  }
}
