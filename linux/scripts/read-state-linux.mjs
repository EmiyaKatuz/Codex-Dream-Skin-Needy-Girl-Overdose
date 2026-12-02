import fs from "node:fs";
import path from "node:path";

const integers = new Map([
  ["schemaVersion", [1, 1]], ["port", [1024, 65535]],
  ["injectorPid", [1, 2147483647]], ["codexPid", [1, 2147483647]],
]);
const strings = new Set(["platform", "projectRoot", "themeDir", "codexExe", "updatedAt", "browserId"]);
const limit = 64 * 1024;

function readState(file) {
  const parts = file.split("/");
  if (parts.shift() !== "" || parts.some(part => !part || part === "." || part === "..")) {
    throw new Error("Invalid state path");
  }
  const name = parts.pop();
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const directoryFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
  let fd = fs.openSync("/", directoryFlags);
  try {
    for (const part of parts) {
      const child = fs.openSync(path.join("/proc/self/fd", String(fd), part), directoryFlags);
      fs.closeSync(fd);
      fd = child;
    }
    const leaf = fs.openSync(path.join("/proc/self/fd", String(fd), name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    fs.closeSync(fd);
    fd = leaf;
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > limit) throw new Error("Invalid state file");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size || length > limit) throw new Error("State changed during read");
    const source = new TextDecoder("utf-8", {fatal: true}).decode(bytes.subarray(0, length));
    const state = JSON.parse(source);
    if (!state || Object.getPrototypeOf(state) !== Object.prototype || state.platform !== "linux" ||
        state.schemaVersion !== 1 || !Object.hasOwn(state, "port") || !Object.hasOwn(state, "injectorPid")) {
      throw new Error("Invalid state object");
    }
    const keys = new Set();
    for (const match of source.matchAll(/("(?:[^"\\]|\\.)*")\s*(:?)/g)) {
      if (match[2] !== ":") continue;
      const key = JSON.parse(match[1]);
      if (keys.has(key)) throw new Error("Duplicate state field");
      keys.add(key);
    }
    for (const [key, value] of Object.entries(state)) {
      if (integers.has(key)) {
        const [min, max] = integers.get(key);
        if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("Invalid numeric state field");
      } else if (!strings.has(key) || typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error("Invalid text state field");
      }
    }
    return state;
  } finally {
    fs.closeSync(fd);
  }
}

try {
  const [file, key] = process.argv.slice(2);
  const value = readState(file);
  if (Object.hasOwn(value, key)) process.stdout.write(String(value[key]));
} catch {
  console.error("Dream Skin runtime state is unreadable.");
  process.exitCode = 1;
}
