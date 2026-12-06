/** Версия Luna из `package.json` (для `--version` и `clientInfo` MCP-серверов). */
import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;
