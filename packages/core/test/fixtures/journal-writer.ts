/** Второй процесс для undo.test.ts: отмечает `count` разных путей в ходе `t1` сессии `s`. */
import { toAbsPath } from "../../src/platform/paths.ts";
import { UndoJournal } from "../../src/undo.ts";

const [root = "", prefix = "", count = "0"] = process.argv.slice(2);
const journal = await UndoJournal.open(toAbsPath(root), "s");
for (let k = 0; k < Number(count); k++) await journal.beforeWrite("t1", `${prefix}${k}.txt`);
