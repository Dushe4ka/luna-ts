import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildEventSchema } from "@luna/protocol";

const out = join(import.meta.dir, "../schema/events.schema.json");
mkdirSync(join(out, ".."), { recursive: true });
writeFileSync(out, `${JSON.stringify(buildEventSchema(), null, 2)}\n`);
console.log(`wrote ${out}`);
