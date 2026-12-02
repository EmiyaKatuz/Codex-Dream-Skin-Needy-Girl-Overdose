import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

async function processSockets(pid) {
  const directory = `/proc/${pid}/fd`;
  const entries = await fs.readdir(directory);
  const links = await Promise.all(entries.map((fd) => fs.readlink(`${directory}/${fd}`).catch(() => "")));
  return new Set(links.map((link) => /^socket:\[(\d+)\]$/.exec(link)?.[1]).filter(Boolean));
}

// Compare kernel socket inodes and executable identities, including the server end
// of the injector's established TCP connection once the browser socket is open.
export async function verifyLinuxOwner(port, connected = false) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid CDP port");
  const exe = process.env.CODEX_RUNTIME_EXE || process.env.CODEX_EXE;
  if (!exe) throw new Error("Codex executable identity unavailable");
  const expected = await fs.stat(exe, { bigint: true });
  const table = (await fs.readFile("/proc/net/tcp", "utf8")).trim().split("\n").slice(1)
    .map((line) => line.trim().split(/\s+/));
  const address = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const listeners = table.filter((row) => row[1] === address && row[3] === "0A");
  if (listeners.length !== 1) throw new Error("Expected one Codex loopback listener");
  const required = [listeners[0][9]];
  if (connected) {
    const own = await processSockets("self");
    const clients = table.filter((row) => row[2] === address && row[3] === "01" && own.has(row[9]));
    if (clients.length !== 1) throw new Error("Could not identify browser connection");
    const server = table.find((row) => row[1] === address && row[2] === clients[0][1] && row[3] === "01");
    if (!server) throw new Error("Browser connection has no verified local peer");
    required.push(server[9]);
  }
  for (const pid of await fs.readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const actual = await fs.stat(`/proc/${pid}/exe`, { bigint: true }).catch(() => null);
    if (actual?.dev !== expected.dev || actual.ino !== expected.ino) continue;
    const sockets = await processSockets(pid).catch(() => new Set());
    if (required.every((inode) => sockets.has(inode))) return;
  }
  throw new Error("CDP connection does not belong to the selected Codex executable");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await verifyLinuxOwner(Number(process.argv[2])); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
