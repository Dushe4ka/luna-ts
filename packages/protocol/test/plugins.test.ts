import { expect, test } from "bun:test";
import { PackageManifest, PluginAction, PluginCard, PluginSource } from "../src/plugins.ts";

const manifest = {
  format: "portable",
  name: "minutes",
  version: "1",
  description: "",
  parts: [{ kind: "skill", name: "notes", path: "skills/notes/SKILL.md" }],
  issues: [],
};
test("only reviewed sources, never raw paths or tokens", () => {
  expect(PluginSource.safeParse({ kind: "folder", path: "/tmp" }).success).toBe(false);
  expect(PluginSource.safeParse({ kind: "zip", ticket: "selected", token: "secret" }).success).toBe(
    false,
  );
  expect(
    PluginAction.safeParse({
      action: "install",
      reviewId: "selected",
      parts: ["skill:notes"],
      enabled: true,
    }).success,
  ).toBe(false);
});
test("no credentials, unsafe package paths or ambiguous version", () => {
  expect(PackageManifest.parse(manifest).parts[0]?.name).toBe("notes");
  for (const path of ["../a", "a/../b", "/root", "C:/root", "a\\b"])
    expect(
      PackageManifest.safeParse({ ...manifest, parts: [{ ...manifest.parts[0], path }] }).success,
    ).toBe(false);
  expect(PackageManifest.safeParse({ ...manifest, version: "" }).success).toBe(false);
  expect(PackageManifest.safeParse({ ...manifest, token: "secret" }).success).toBe(false);
});
test("installed does not mean enabled", () => {
  const card = PluginCard.parse({
    ...manifest,
    id: "pkg:abc",
    origin: "local",
    revision: "abc",
    scope: "user",
    installed: true,
  });
  expect(card.enabled).toBe(false);
});

test("rejects mismatched components, credentials and ambiguous paths", () => {
  for (const part of [
    { kind: "skill", name: "a" },
    { kind: "skill", name: "a", path: "a.md", server: { type: "stdio", command: "x" } },
    { kind: "mcp", name: "b" },
    { kind: "mcp", name: "b", server: { type: "http", url: "https://user:secret@service.test" } },
    {
      kind: "mcp",
      name: "b",
      server: { type: "http", url: "https://service.test", headers: { Authorization: "secret" } },
    },
    { kind: "mcp", name: "b", server: { type: "stdio", command: "../a" } },
  ])
    expect(PackageManifest.safeParse({ ...manifest, parts: [part] }).success).toBe(false);
});
