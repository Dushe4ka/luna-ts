/** Другой процесс для server-trust.test.ts: отмечает папку доверенной в `luna_projects`. */
import { ProjectIndex, toAbsPath } from "@luna/core";

const [db = "", folder = ""] = process.argv.slice(2);
const index = new ProjectIndex(db);
try {
  index.trust(toAbsPath(folder));
} finally {
  index.close();
}
