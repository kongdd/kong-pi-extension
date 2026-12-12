import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);

test("npm package declares and includes every extension", () => {
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const helpers = ["herdr-inbox.ts", "png.ts", "clip-preview.cjs"];
  const sources = readdirSync(new URL("src/", root)).filter(name => name.endsWith(".ts") && !helpers.includes(name));
  assert.deepEqual(
    [...manifest.pi.extensions].sort(),
    sources.map((name) => `./src/${name}`).sort(),
  );

  const result = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: root, encoding: "utf8" }));
  const pack = Array.isArray(result) ? result[0] : result[manifest.name];
  const files = new Set(pack.files.map((file) => file.path));
  for (const path of [...manifest.pi.extensions, ...helpers.map(name => `./src/${name}`)]) {
    assert.ok(files.has(path.slice(2)), `${path} missing from npm package`);
  }
});
