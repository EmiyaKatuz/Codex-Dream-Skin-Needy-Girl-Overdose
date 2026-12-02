import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { verifyImageDecode } from "../runtime/decode-theme-image.mjs";
import { readImageMetadata } from "../runtime/image-metadata.mjs";

for (const filename of ["rgba.png", "progressive.jpg", "lossy.webp", "lossless.webp", "animated.webp"]) {
  test(`bounded decoder verifies ${filename} pixels and dimensions`, async () => {
    const bytes = await fs.readFile(new URL(`./image-decoder/fixtures/${filename}`, import.meta.url));
    const metadata = readImageMetadata(bytes);
    assert.deepEqual([metadata.width, metadata.height], [16, 12]);
    await verifyImageDecode(bytes, metadata);
    await assert.rejects(verifyImageDecode(bytes, { ...metadata, width: 15 }));
    await assert.rejects(verifyImageDecode(bytes.subarray(0, Math.floor(bytes.length / 2)), metadata));
  });
}
