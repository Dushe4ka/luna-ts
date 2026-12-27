// Only in disposable release checkouts. Use the desktop tag for the bundled server and CLI.
const tag = process.env.GITHUB_REF_NAME;
const version = tag?.match(/^desktop-v(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?)$/i)?.[1];
if (!version) throw new Error("Expected desktop-vX.Y.Z");
const manifest = Bun.file(new URL("../../apps/luna/package.json", import.meta.url));
const pkg = await manifest.json();
await Bun.write(manifest, `${JSON.stringify({ ...pkg, version }, null, 2)}\n`);

export {};
