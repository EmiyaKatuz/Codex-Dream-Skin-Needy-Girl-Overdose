import { createHash, randomFillSync } from "node:crypto";
import fs from "node:fs/promises";
import { Worker, parentPort, workerData } from "node:worker_threads";

let lastValidatedDigest;

export async function verifyImageDecode(bytes, metadata) {
  if (!metadata || !bytes.length || bytes.length > 16 * 1024 * 1024) {
    throw new Error("Theme image metadata is invalid or exceeds the 16384px / 50MP safety limit");
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest === lastValidatedDigest) return;
  // WebAssembly limits decoder memory. A disposable worker also bounds CPU time.
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { bytes: Uint8Array.from(bytes), width: metadata.width, height: metadata.height },
    execArgv: [],
  });
  try {
    const valid = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => resolve(false), 15_000);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => {
        clearTimeout(deadline);
        resolve(false);
      });
    });
    if (valid !== true) throw new Error("Theme background image failed full pixel decoding");
  } finally {
    await worker.terminate();
  }
  lastValidatedDigest = digest;
}

if (parentPort && workerData?.bytes instanceof Uint8Array) {
  const memory = new WebAssembly.Memory({ initial: 32, maximum: 8192 });
  const wasm = await fs.readFile(new URL("./image-decoder.wasm", import.meta.url));
  const { instance } = await WebAssembly.instantiate(wasm, {
    env: { memory },
    wasi_snapshot_preview1: {
      random_get(address, length) {
        randomFillSync(new Uint8Array(memory.buffer, address, length));
        return 0;
      },
    },
  });
  const { bytes, width, height } = workerData;
  instance.exports._initialize();
  const input = instance.exports.malloc(bytes.length);
  if (input) new Uint8Array(memory.buffer, input, bytes.length).set(bytes);
  parentPort.postMessage(Boolean(input && instance.exports.validate(input, bytes.length, width, height)));
}
