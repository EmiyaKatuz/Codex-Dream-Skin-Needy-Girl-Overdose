import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { decodeAndValidateSafeCss } from "../assets/safe-css-validator.mjs";
import { runtimeThemeContentFingerprint } from "./theme-content-fingerprint.mjs";

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CSS_BYTES = 256 * 1024;
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

function assertContained(rootPath, candidatePath, label) {
  const relative = path.relative(rootPath, candidatePath);
  if (
    relative === ""
    || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  ) return;
  throw new Error(`${label} must stay inside its theme directory`);
}

function sameStat(left, right) {
  return left.isFile() && right.isFile()
    && left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

async function readStableFile(filePath, label, maxBytes) {
  let handle;
  try {
    handle = await fs.open(filePath, OPEN_FLAGS);
  } catch (error) {
    if (error.code === "ELOOP") throw new Error(`${label} must not be a symbolic link`);
    throw error;
  }
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error(`${label} must be a regular file`);
    if (before.size > maxBytes) throw new Error(`${label} is larger than ${maxBytes} bytes`);
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error(`${label} changed while it was being staged`);
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (!sameStat(before, after)) {
      throw new Error(`${label} changed while it was being staged`);
    }
    if (bytes.length > maxBytes) throw new Error(`${label} is larger than ${maxBytes} bytes`);
    return { bytes, stat: after };
  } finally {
    await handle.close();
  }
}

async function readOptionalStableFile(filePath, label, maxBytes) {
  try {
    return await readStableFile(filePath, label, maxBytes);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function decodeJson(bytes, label) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw new Error(`${label} contains NUL characters`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

async function writeExclusive(filePath, bytes) {
  const temporary = path.join(path.dirname(filePath), `.theme-write-${randomUUID()}`);
  try {
    await fs.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, filePath);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

async function snapshot(sourceRoot) {
  const configPath = path.join(sourceRoot, "theme.json");
  const config = await readStableFile(configPath, "Theme config", MAX_CONFIG_BYTES);
  const theme = decodeJson(config.bytes, "Theme config");
  if (theme?.schemaVersion !== 1 || typeof theme.image !== "string" || !theme.image) {
    throw new Error("Theme config has an unsupported schema or image field");
  }
  if (path.basename(theme.image) !== theme.image) {
    throw new Error("Theme image must stay inside its theme directory");
  }
  if ([".", "..", "theme.json", "theme.css"].includes(theme.image.toLowerCase())) {
    throw new Error("Theme image must use a distinct filename");
  }
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(theme.image)) {
    throw new Error("Theme image contains control characters");
  }

  const imagePath = path.resolve(sourceRoot, theme.image);
  assertContained(sourceRoot, imagePath, "Theme image");
  const [image, safeCss] = await Promise.all([
    readStableFile(imagePath, "Theme image", MAX_IMAGE_BYTES),
    readOptionalStableFile(path.join(sourceRoot, "theme.css"), "Theme Safe CSS", MAX_CSS_BYTES),
  ]);
  if (image.bytes.length < 1) throw new Error("Theme image is empty");
  if (safeCss) decodeAndValidateSafeCss(safeCss.bytes);

  return {
    theme, config: config.bytes, image: image.bytes, css: safeCss?.bytes,
    contentFingerprint: runtimeThemeContentFingerprint(theme, image.bytes, safeCss?.bytes ?? null),
  };
}

async function writeSnapshot(directory, pack) {
  await writeExclusive(path.join(directory, pack.theme.image), pack.image);
  if (pack.css) await writeExclusive(path.join(directory, "theme.css"), pack.css);
  await writeExclusive(path.join(directory, "theme.json"), pack.config);
}

// Darwin's volume/file-ID namespace and Linux's descriptor filesystem name
// the opened directory itself, even after a rename. Keep each handle live
// while its children are accessed and verify filesystem support before use.
async function pinDirectory(directory, handles) {
  const handle = await fs.open(directory, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  handles.push(handle);
  const stat = await handle.stat({ bigint: true });
  const pinned = process.platform === "darwin"
    ? `/.vol/${stat.dev}/${stat.ino}`
    : `/proc/${process.pid}/fd/${handle.fd}`;
  const resolved = await fs.stat(pinned, { bigint: true });
  if (resolved.dev !== stat.dev || resolved.ino !== stat.ino || !resolved.isDirectory()) {
    throw new Error("Cannot pin the managed theme directory");
  }
  return pinned;
}

async function makeDirectory(directory) {
  try { await fs.mkdir(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
}

async function unlinkIfPresent(file) {
  try { await fs.unlink(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function commitSnapshot(active, stage, stagedFiles, pack) {
  const changes = [
    [pack.theme.image, pack.image],
    ["theme.css", pack.css],
    ["theme.json", pack.config],
  ];
  const committed = [];
  try {
    for (const [name, content] of changes) {
      const target = path.join(active, name);
      const backupName = `.backup-${randomUUID()}`;
      const backup = path.join(stage, backupName);
      let existed = true;
      try {
        const stat = await fs.lstat(target);
        if (!stat.isFile()) throw new Error("Active theme entry must be a regular file");
        await fs.link(target, backup);
        stagedFiles.push(backupName);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        existed = false;
      }
      if (content) await writeExclusive(target, content);
      else if (existed) await fs.unlink(target);
      committed.push({ target, backup, existed });
    }
  } catch (error) {
    // Restore the previous image and CSS if the JSON commit marker failed.
    for (const { target, backup, existed } of committed.reverse()) {
      if (existed) await fs.rename(backup, target);
      else await unlinkIfPresent(target);
    }
    throw error;
  }
}

async function manageSnapshot(mode, stateRoot, source, expected, pinnedState) {
  const relative = path.relative(stateRoot, source);
  if (!/^(?:themes\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}|(?:\.community-apply-[^/]+|recovery\/community-[^/]+)\/active-before)$/.test(relative)) {
    throw new Error("Invalid theme source directory");
  }
  if (mode === "--snapshot" && !/^\.community-apply-[^/]+\/active-before$/.test(relative)) {
    throw new Error("Invalid rollback snapshot destination");
  }
  const handles = [];
  let stage, stageEntry;
  let retained = false;
  const stagedFiles = [];
  try {
    // HOME may be a platform alias. Follow it once, then pin every managed
    // component from the home directory down, rejecting links at each open.
    const home = process.env.HOME;
    if (stateRoot !== path.join(home, "Library/Application Support/CodexDreamSkinStudio")) {
      throw new Error("Invalid theme state directory");
    }
    let root = await pinDirectory(await fs.realpath(home), handles);
    for (const name of ["Library", "Application Support", "CodexDreamSkinStudio"]) {
      root = await pinDirectory(path.join(root, name), handles);
    }
    if (pinnedState && root !== pinnedState) throw new Error("Theme state directory changed");
    const snapshotMode = mode === "--snapshot";
    let sourceRoot = root;
    for (const name of (snapshotMode ? "theme" : relative).split("/")) {
      sourceRoot = await pinDirectory(path.join(sourceRoot, name), handles);
    }
    const pack = await snapshot(sourceRoot);
    if (expected && pack.contentFingerprint !== expected) throw new Error("Saved theme fingerprint changed");

    if (snapshotMode) {
      const transaction = await pinDirectory(path.join(root, path.dirname(relative)), handles);
      stageEntry = path.join(transaction, "active-before");
      await fs.mkdir(stageEntry, { mode: 0o700 });
    } else {
      stageEntry = await fs.mkdtemp(path.join(root, ".theme-switch."));
    }
    stage = await pinDirectory(stageEntry, handles);
    stagedFiles.push(pack.theme.image, "theme.css", "theme.json");
    await writeSnapshot(stage, pack);
    const validator = fileURLToPath(new URL("./injector.mjs", import.meta.url));
    const check = spawnSync(process.execPath, [validator, "--check-payload", "--theme-dir", stage], { stdio: "ignore" });
    if (check.status !== 0) throw new Error("Theme pack failed payload validation");

    if (snapshotMode) {
      retained = true;
      return pack;
    }
    await makeDirectory(path.join(root, "theme"));
    const active = await pinDirectory(path.join(root, "theme"), handles);
    await commitSnapshot(active, stage, stagedFiles, pack);
    const keep = new Set(["theme.json", pack.theme.image, ...(pack.css ? ["theme.css"] : [])]);
    for (const entry of await fs.readdir(active, { withFileTypes: true })) {
      if (entry.isFile() && !keep.has(entry.name)) await unlinkIfPresent(path.join(active, entry.name));
    }
    return pack;
  } finally {
    try {
      if (stage && !retained) {
        for (const name of stagedFiles) await unlinkIfPresent(path.join(stage, name));
        const current = await fs.lstat(stageEntry, { bigint: true });
        const pinned = await fs.stat(stage, { bigint: true });
        if (current.dev === pinned.dev && current.ino === pinned.ino) await fs.rmdir(stageEntry);
      }
    } finally {
      for (const handle of handles.reverse()) await handle.close();
    }
  }
}

const [first, second, third, fourth, pinnedState] = process.argv.slice(2);
let pack;
if (first === "--publish" || first === "--snapshot") {
  pack = await manageSnapshot(first, second, third, fourth, pinnedState);
} else {
  if (!first || !second) throw new Error("Expected source and stage directories");
  pack = await snapshot(await fs.realpath(first));
  await writeSnapshot(await fs.realpath(second), pack);
}
process.stdout.write(JSON.stringify({
  image: pack.theme.image, name: pack.theme.name, contentFingerprint: pack.contentFingerprint,
}));
