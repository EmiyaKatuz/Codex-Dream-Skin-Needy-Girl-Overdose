import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const readers = [];
if (process.platform !== "win32") {
  readers.push(["macOS", file => ["/usr/bin/perl", path.join(root, "macos/scripts/read-state-macos.pl"), file, "field", "port"],
    { schemaVersion: 4, platform: "darwin-arm64", session: "paused", injectorPid: 0, port: 9341 }]);
}
if (process.platform === "linux") {
  readers.push(["Linux", file => [process.execPath, path.join(root, "linux/scripts/read-state-linux.mjs"), file, "port"],
    { schemaVersion: 1, platform: "linux", injectorPid: 42, port: 9341, projectRoot: "/app",
      themeDir: "/state/theme", codexExe: "/bin/codex", updatedAt: "2026-01-01T00:00:00Z" }]);
}
for (const [platform, command, state] of readers) {
  test(`${platform} lifecycle reads a complete bounded state from a regular file`, async t => {
    const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), "dream-state-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const parent = path.join(dir, "state");
    await mkdir(parent);
    const file = path.join(parent, "state.json");
    const read = (target = file) => {
      const [exe, ...args] = command(target);
      const result = spawnSync(exe, args, { encoding: "utf8", timeout: 5000 });
      assert.ifError(result.error);
      return result;
    };
    const valid = JSON.stringify(state);
    await writeFile(file, valid.padEnd(65536, " "));
    const exact = read();
    assert.equal(exact.status, 0, exact.stderr);
    assert.equal(exact.stdout, "9341");

    await symlink(file, path.join(dir, "linked-file"));
    await symlink(parent, path.join(dir, "linked-dir"));
    for (const target of [parent, path.join(dir, "linked-file"), path.join(dir, "linked-dir/state.json")]) {
      assert.notEqual(read(target).status, 0);
    }
    const alias = path.join(dir, "second-link");
    await link(file, alias);
    assert.notEqual(read().status, 0);
    await rm(alias);
    for (const invalid of ["", valid.padEnd(65537, " "), JSON.stringify({ ...state, port: "9341" }),
      JSON.stringify({ ...state, unexpected: true }), valid.replace("{", '{"p\\u006frt":9341,')]) {
      await writeFile(file, invalid);
      const rejected = read();
      assert.notEqual(rejected.status, 0);
      assert.equal(rejected.stdout, "");
    }
  });
}
