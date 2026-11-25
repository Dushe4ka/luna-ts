import { setApiKey } from "../../src/config/credentials.ts";
import { PROVIDERS } from "../../src/config/providers.ts";

const provider = process.argv[2] ?? "anthropic";
for (let i = 0; i < 10; i++)
  setApiKey(provider, `key-${provider}`, { env: process.env, registry: PROVIDERS });
