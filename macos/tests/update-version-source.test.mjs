import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const macosRoot = path.resolve(here, "..");
const appDelegate = await fs.readFile(
  path.join(macosRoot, "menubar-app/Sources/CodexDreamSkinMenuBar/AppDelegate.swift"),
  "utf8",
);
const updateScript = await fs.readFile(
  path.join(macosRoot, "scripts/check-update-macos.sh"),
  "utf8",
);

test("manual and background updates both use the bundled version", () => {
  const calls = [...appDelegate.matchAll(/(\w+)Script\(named: "check-update-macos\.sh"\)/g)];
  assert.deepEqual(calls.map(([, source]) => source), ["bundled", "bundled"]);
});

test("menu actions and installer configuration use the bundled engine", async () => {
  assert.doesNotMatch(appDelegate, /installedScript\(|runInstalledScript\(/);
  assert.match(appDelegate, /bundledScript\(named: "restore-dream-skin-macos\.sh"\)/);
  const installer = await fs.readFile(path.join(macosRoot, "scripts/install-dream-skin-macos.sh"), "utf8");
  assert.match(installer, /if "\$SCRIPT_DIR\/install-dream-skin-macos\.sh" "\$\{install_args\[@\]\}"/);
  assert.doesNotMatch(installer, /"\$INSTALL_ROOT\/scripts\/install-dream-skin-macos\.sh"/);
});

test("the script still derives its current version from its own root", () => {
  // If this ever changes to read an absolute installed path, preferring the
  // bundled copy would stop fixing anything.
  assert.match(updateScript, /ROOT="\$\(cd "\$\(dirname "\$0"\)\/\.\." && pwd -P\)"/);
  assert.match(updateScript, /VERSION_PATH="\$ROOT\/VERSION"/);
});
