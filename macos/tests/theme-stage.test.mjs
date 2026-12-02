import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const macosRoot = path.resolve(here, "..");
const stageScript = path.join(macosRoot, "scripts", "stage-theme.mjs");
const fixtureAsset = path.join(macosRoot, "assets", "dream-reference.jpg");
const tempRoot = await fs.mkdtemp(path.join("/tmp", "codex-dream-skin-stage-"));

function runStage(...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [stageScript, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: tempRoot },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr || `stage-theme exited with ${code}`));
    });
  });
}

try {
  const source = path.join(tempRoot, "themes", "preset-race");
  const stage = path.join(tempRoot, "stage");
  await fs.mkdir(source, { recursive: true });
  await fs.mkdir(stage);
  await fs.copyFile(fixtureAsset, path.join(source, "background-a.jpg"));
  await fs.writeFile(
    path.join(source, "theme.json"),
    `${JSON.stringify({ schemaVersion: 1, id: "preset-race", name: "A", image: "background-a.jpg" })}\n`,
  );

  const stagedIdentity = JSON.parse(await runStage(source, stage));
  assert.equal(stagedIdentity.image, "background-a.jpg");
  assert.match(stagedIdentity.contentFingerprint, /^[0-9a-f]{64}$/);
  const stagedConfig = JSON.parse(await fs.readFile(path.join(stage, "theme.json"), "utf8"));
  assert.equal(stagedConfig.image, "background-a.jpg");
  const stagedBeforeMutation = await fs.readFile(path.join(stage, "background-a.jpg"));

  // A source edit after staging must not change the pair that is about to be
  // published. This is the regression for switch-theme's old copy-after-
  // validation TOCTOU window.
  await fs.copyFile(fixtureAsset, path.join(source, "background-b.jpg"));
  await fs.writeFile(
    path.join(source, "theme.json"),
    `${JSON.stringify({ schemaVersion: 1, id: "preset-race", name: "B", image: "background-b.jpg" })}\n`,
  );
  await fs.writeFile(path.join(source, "background-a.jpg"), Buffer.from("changed-after-stage"));
  assert.deepEqual(await fs.readFile(path.join(stage, "background-a.jpg")), stagedBeforeMutation);
  assert.equal(JSON.parse(await fs.readFile(path.join(stage, "theme.json"), "utf8")).name, "A");

  const secondStage = path.join(tempRoot, "stage-second");
  await fs.mkdir(secondStage);
  const secondIdentity = JSON.parse(await runStage(stage, secondStage));
  assert.equal(secondIdentity.contentFingerprint, stagedIdentity.contentFingerprint);
  await fs.writeFile(
    path.join(stage, "theme.css"),
    '[data-ds-part="root"] { color: var(--ds-theme-color-text); }\n',
  );
  const cssStage = path.join(tempRoot, "stage-css");
  await fs.mkdir(cssStage);
  const cssIdentity = JSON.parse(await runStage(stage, cssStage));
  assert.notEqual(cssIdentity.contentFingerprint, stagedIdentity.contentFingerprint);

  const outside = path.join(tempRoot, "outside.jpg");
  await fs.copyFile(fixtureAsset, outside);
  const traversal = path.join(tempRoot, "traversal");
  await fs.mkdir(traversal);
  await fs.writeFile(
    path.join(traversal, "theme.json"),
    `${JSON.stringify({ schemaVersion: 1, id: "bad", image: "../outside.jpg" })}\n`,
  );
  const traversalStage = path.join(tempRoot, "traversal-stage");
  await fs.mkdir(traversalStage);
  await assert.rejects(runStage(traversal, traversalStage), /inside its theme directory/);

  const symlink = path.join(tempRoot, "symlink");
  await fs.mkdir(symlink);
  await fs.symlink(outside, path.join(symlink, "background.jpg"));
  await fs.writeFile(
    path.join(symlink, "theme.json"),
    `${JSON.stringify({ schemaVersion: 1, id: "bad-link", image: "background.jpg" })}\n`,
  );
  const symlinkStage = path.join(tempRoot, "symlink-stage");
  await fs.mkdir(symlinkStage);
  await assert.rejects(runStage(symlink, symlinkStage), /symbolic link/);

  const state = path.join(tempRoot, "Library/Application Support/CodexDreamSkinStudio");
  const saved = path.join(state, "themes/demo");
  await fs.mkdir(saved, { recursive: true });
  await fs.copyFile(path.join(macosRoot, "assets/theme.json"), path.join(saved, "theme.json"));
  await fs.copyFile(fixtureAsset, path.join(saved, "dream-reference.jpg"));
  const active = path.join(state, "theme");
  const unrelated = path.join(tempRoot, "unrelated");
  await fs.mkdir(unrelated);
  await fs.writeFile(path.join(unrelated, "keep"), "original");
  await fs.symlink(unrelated, active);
  await assert.rejects(runStage("--publish", state, saved));
  assert.deepEqual(await fs.readdir(unrelated), ["keep"]);
  await fs.unlink(active);
  await runStage("--publish", state, saved);
  const original = await fs.readFile(path.join(active, "dream-reference.jpg"));
  const activeConfig = await fs.readFile(path.join(active, "theme.json"));
  const savedConfig = JSON.parse(activeConfig);
  await fs.writeFile(path.join(saved, "theme.json"), JSON.stringify({ ...savedConfig, art: { focusX: 2 } }));
  await assert.rejects(runStage("--publish", state, saved), /theme.json has an invalid art.focusX field/);
  await fs.writeFile(path.join(saved, "theme.json"), activeConfig);
  await fs.writeFile(path.join(saved, "dream-reference.jpg"), original.subarray(0, 1024));
  await assert.rejects(runStage("--publish", state, saved), /Theme background image failed full pixel decoding/);
  assert.deepEqual(await fs.readFile(path.join(active, "theme.json")), activeConfig);
  assert.deepEqual(await fs.readFile(path.join(active, "dream-reference.jpg")), original);
  await fs.writeFile(path.join(saved, "dream-reference.jpg"), original);
  const transaction = path.join(state, ".community-apply-test");
  await fs.mkdir(transaction);
  const rollback = path.join(transaction, "active-before");
  await runStage("--snapshot", state, rollback);
  assert.deepEqual(await fs.readFile(path.join(rollback, "dream-reference.jpg")), original);
  await assert.rejects(runStage("--snapshot", state, rollback));
  await assert.rejects(runStage("--snapshot", state, unrelated));
  assert.deepEqual(await fs.readFile(path.join(rollback, "dream-reference.jpg")), original);
  await fs.unlink(path.join(active, "theme.json"));
  await fs.mkdir(path.join(active, "theme.json"));
  await fs.writeFile(path.join(active, "dream-reference.jpg"), "previous image");
  await assert.rejects(runStage("--publish", state, saved));
  assert.equal(await fs.readFile(path.join(active, "dream-reference.jpg"), "utf8"), "previous image");

  console.log("PASS: theme staging snapshots a matched pair and binds it to a stable content fingerprint.");
} finally {
  await fs.rm(tempRoot, { recursive: true, force: true });
}
