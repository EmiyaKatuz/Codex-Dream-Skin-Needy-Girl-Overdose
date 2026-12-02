import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { Worker, parentPort, workerData } from "node:worker_threads";

let lastValidated;

export async function verifyImageDecode(bytes, metadata) {
  if (!metadata || !bytes.length || bytes.length > 16 * 1024 * 1024) {
    throw new Error("Theme image metadata is invalid or exceeds the 16384px / 50MP safety limit");
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest === lastValidated?.digest && metadata.width === lastValidated.width
      && metadata.height === lastValidated.height) return;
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
  lastValidated = { digest, width: metadata.width, height: metadata.height };
}

// WebP animations contain individually compressed frames in ANMF chunks.
// Wuffs decodes the frame bitstreams after they are wrapped as ordinary WebPs.
function* webpChunks(data, offset) {
  while (offset < data.length) {
    if (data.length - offset < 8) throw new Error("Incomplete WebP chunk header");
    const type = data.toString("latin1", offset, offset + 4);
    const length = data.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + length + (length % 2);
    if (offset > data.length) throw new Error("Incomplete WebP chunk");
    yield { type, data: data.subarray(start, start + length) };
  }
}

function validateWebpAnimation(bytes, width, height, validateFrame) {
  if (bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.readUInt32LE(16) !== 10
      || (bytes.readUInt32LE(20) & 0xffffffc1) !== 0
      || bytes.readUIntLE(24, 3) + 1 !== width || bytes.readUIntLE(27, 3) + 1 !== height) return false;
  let haveAnimation = false;
  let pixels = 0;
  for (const chunk of webpChunks(bytes, 30)) {
    if (chunk.type === "ANIM") {
      if (haveAnimation || chunk.data.length !== 6) return false;
      haveAnimation = true;
    } else if (chunk.type === "ANMF") {
      const frame = chunk.data;
      if (!haveAnimation || frame.length < 24 || (frame[15] & 0xfc) !== 0) return false;
      const frameWidth = frame.readUIntLE(6, 3) + 1;
      const frameHeight = frame.readUIntLE(9, 3) + 1;
      pixels += frameWidth * frameHeight;
      if (pixels > 50_000_000 || frame.readUIntLE(0, 3) * 2 + frameWidth > width
          || frame.readUIntLE(3, 3) * 2 + frameHeight > height) return false;
      let alpha = false;
      let bitstream = false;
      for (const inner of webpChunks(frame, 16)) {
        if (inner.type === "ALPH") {
          if (alpha || bitstream) return false;
          alpha = true;
        } else if (inner.type === "VP8 " || inner.type === "VP8L") {
          if (bitstream || (alpha && inner.type === "VP8L")) return false;
          bitstream = true;
        }
      }
      if (!bitstream) return false;
      const headerLength = alpha ? 30 : 12;
      const image = Buffer.alloc(headerLength + frame.length - 16);
      image.write("RIFF", 0);
      image.writeUInt32LE(image.length - 8, 4);
      image.write("WEBP", 8);
      if (alpha) {
        image.write("VP8X", 12);
        image.writeUInt32LE(10, 16);
        image[20] = 0x10;
        image.writeUIntLE(frameWidth - 1, 24, 3);
        image.writeUIntLE(frameHeight - 1, 27, 3);
      }
      frame.copy(image, headerLength, 16);
      if (!validateFrame(image, frameWidth, frameHeight)) return false;
    } else if (["VP8X", "VP8 ", "VP8L", "ALPH"].includes(chunk.type)) {
      return false;
    }
  }
  return pixels > 0;
}

if (parentPort && workerData?.bytes instanceof Uint8Array) {
  const memory = new WebAssembly.Memory({ initial: 32, maximum: 8192 });
  const wasm = await fs.readFile(new URL("./image-decoder.wasm", import.meta.url));
  const { instance } = await WebAssembly.instantiate(wasm, { env: { memory } });
  const { width, height } = workerData;
  const bytes = Buffer.from(workerData.bytes.buffer, workerData.bytes.byteOffset, workerData.bytes.byteLength);
  function validateFrame(frame, frameWidth, frameHeight) {
    instance.exports.reset_arena();
    const input = instance.exports.malloc(frame.length);
    if (!input) return false;
    new Uint8Array(memory.buffer, input, frame.length).set(frame);
    return instance.exports.validate(input, frame.length, frameWidth, frameHeight) === 1;
  }
  const animatedWebp = bytes.length >= 30 && bytes.toString("latin1", 0, 4) === "RIFF"
    && bytes.toString("latin1", 8, 16) === "WEBPVP8X" && (bytes[20] & 2) !== 0;
  parentPort.postMessage(animatedWebp
    ? validateWebpAnimation(bytes, width, height, validateFrame)
    : validateFrame(bytes, width, height));
}
