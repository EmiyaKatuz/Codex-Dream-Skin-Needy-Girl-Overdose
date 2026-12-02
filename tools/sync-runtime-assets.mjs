#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { cacheableCssPredicateManifest } from "./css-predicate-cache.mjs";

const toolsRoot = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(toolsRoot, "..");
const checkOnly = process.argv.slice(2).includes("--check");
const unknown = process.argv.slice(2).filter((arg) => arg !== "--check");
if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]}`);

const selectorSource = await fs.readFile(path.join(toolsRoot, "selectors.json"), "utf8");
const contract = JSON.parse(selectorSource);
if (contract.schema !== "codex-dream-skin-selectors/1" || !Array.isArray(contract.selectors)) {
  throw new Error("tools/selectors.json has an unsupported schema");
}
const selectors = new Map();
for (const entry of contract.selectors) {
  if (!entry?.key || !entry?.selector || selectors.has(entry.key)) {
    throw new Error(`Invalid or duplicate selector key: ${entry?.key || "<missing>"}`);
  }
  selectors.set(entry.key, entry.selector);
}

function compileSelectorTokens(source, sourceName) {
  const compiled = source.replace(/__DREAM_SELECTOR_([A-Z0-9_]+)__/g, (token, identifier) => {
    const key = identifier.toLowerCase().replaceAll("_", "-");
    const selector = selectors.get(key);
    if (!selector) throw new Error(`${sourceName} references unknown selector token ${token}`);
    return selector;
  });
  const unresolved = compiled.match(/__DREAM_SELECTOR_[A-Za-z0-9_]+__/);
  if (unresolved) throw new Error(`${sourceName} contains unresolved selector token ${unresolved[0]}`);
  return compiled;
}

function compileRuntime(source) {
  const token = "__DREAM_SKIN_SELECTORS_JSON__";
  const occurrences = source.split(token).length - 1;
  if (occurrences !== 1) {
    throw new Error(`runtime/renderer-inject.js must contain exactly one ${token} token`);
  }
  // The renderer needs only executable selector data. Keep the full
  // contract (including verification provenance and retired probes) in the
  // staged selectors.json, but do not ship documentation/fossil strings in
  // every page payload. This projection is still generated exclusively from
  // tools/selectors.json, so there is no second editable selector source.
  const runtimeContract = {
    schema: contract.schema,
    selectors: contract.selectors.map(({ key, selector, tier, scope, required }) => ({
      key, selector, tier, scope, required: Boolean(required),
    })),
    stableTestids: Array.isArray(contract.stableTestids) ? [...contract.stableTestids] : [],
  };
  const css = compileSelectorTokens(sourceCss, "runtime/dream-skin.css") + "\n" + sourceInternetAngelExtensionCss;
  return source.replace(token, () => JSON.stringify(runtimeContract))
    .replace("__DREAM_SKIN_CSS_PREDICATES_JSON__", () => JSON.stringify(cacheableCssPredicateManifest(css)));
}

function compileSafeCssFileValidator(source) {
  const canonicalImport = 'from "./safe-css-validator.mjs"';
  const occurrences = source.split(canonicalImport).length - 1;
  if (occurrences !== 1) {
    throw new Error("runtime/validate-safe-css-file.mjs must import the canonical Safe CSS validator once");
  }
  return source.replace(canonicalImport, 'from "../assets/safe-css-validator.mjs"');
}

// Both injectors enforce the 16384px / 50MP decode limits through this parser,
// so the two platform copies must not drift. Windows additionally needs a tiny
// CLI so theme-windows.ps1 can shell out to it; that entry point is appended
// here instead of being maintained as a second hand-edited copy of the parser.
const WINDOWS_IMAGE_METADATA_CLI = `
// Keep the PowerShell theme store on the same strict parser as the injector.
// The CLI is intentionally tiny: it only reads a user-selected file and emits
// validated dimensions; it never writes or follows a caller-provided output.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, imagePath] = process.argv.slice(2);
  if (mode !== "--check" || !imagePath) {
    console.error("Usage: image-metadata.mjs --check <image>");
    process.exitCode = 2;
  } else {
    try {
      const resolved = path.resolve(imagePath);
      const handle = await fs.open(resolved, "r");
      let bytes;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size < 1 || stat.size > 10 * 1024 * 1024) {
          throw new Error("Theme image must be between 1 byte and 10 MiB");
        }
        bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) throw new Error("Theme image changed during validation");
          offset += bytesRead;
        }
        if ((await handle.stat()).size !== bytes.length) throw new Error("Theme image changed during validation");
      } finally {
        await handle.close();
      }
      const metadata = readImageMetadata(bytes, path.extname(resolved));
      if (!metadata) throw new Error("Image metadata is invalid or exceeds the 16384px / 50MP safety limit");
      const { verifyImageDecode } = await import("../assets/decode-theme-image.mjs");
      await verifyImageDecode(bytes, metadata);
      console.log(JSON.stringify(metadata));
    } catch (error) {
      console.error(error?.message ?? String(error));
      process.exitCode = 2;
    }
  }
}
`;

function compileWindowsImageMetadata(source) {
  if (source.includes("process.argv")) {
    throw new Error("runtime/image-metadata.mjs must stay a pure parser; the CLI is appended at sync time");
  }
  const imports = [
    'import fs from "node:fs/promises";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "",
    "",
  ].join("\n");
  return `${imports}${source.trimEnd()}\n${WINDOWS_IMAGE_METADATA_CLI}`;
}

const sourceCss = await fs.readFile(path.join(projectRoot, "runtime", "dream-skin.css"), "utf8");
const sourceRuntime = await fs.readFile(path.join(projectRoot, "runtime", "renderer-inject.js"), "utf8");
const sourceInternetAngelExtensionCss = await fs.readFile(
  path.join(projectRoot, "runtime", "internet-angel-extension.css"),
  "utf8",
);
const sourceInternetAngelExtension = await fs.readFile(
  path.join(projectRoot, "runtime", "internet-angel-extension.js"),
  "utf8",
);
const sourceThemePackageValidator = await fs.readFile(
  path.join(projectRoot, "runtime", "theme-package-validator.mjs"),
  "utf8",
);
const sourceSafeCssValidator = await fs.readFile(
  path.join(projectRoot, "runtime", "safe-css-validator.mjs"),
  "utf8",
);
const sourceSafeCssPolicy = await fs.readFile(
  path.join(projectRoot, "runtime", "safe-css-policy.json"),
  "utf8",
);
const sourceSafeCssFileValidator = await fs.readFile(
  path.join(projectRoot, "runtime", "validate-safe-css-file.mjs"),
  "utf8",
);
const sourceImageMetadata = await fs.readFile(
  path.join(projectRoot, "runtime", "image-metadata.mjs"),
  "utf8",
);
const outputs = [
  ...await Promise.all(["decode-theme-image.mjs", "image-decoder.wasm", "image-decoder-LICENSE.txt"].map(async (name) => ({
    content: await fs.readFile(path.join(projectRoot, "runtime", name)),
    paths: ["macos", "windows", "linux"].map((platform) => `${platform}/assets/${name}`),
  }))),
  {
    content: await fs.readFile(path.join(projectRoot, "runtime", "cdp-browser-session.mjs"), "utf8"),
    paths: ["macos/assets/cdp-browser-session.mjs", "linux/assets/cdp-browser-session.mjs"],
  },
  {
    content: await fs.readFile(path.join(projectRoot, "runtime", "theme-preferences.mjs"), "utf8"),
    paths: ["macos/assets/theme-preferences.mjs", "windows/assets/theme-preferences.mjs", "linux/assets/theme-preferences.mjs"],
  },
  ...await Promise.all(["retired-theme-migration.mjs", "retired-theme-catalog.json"].map(async (name) => ({
    content: await fs.readFile(path.join(projectRoot, "runtime", name), "utf8"),
    paths: ["macos", "windows", "linux"].map((platform) => `${platform}/assets/${name}`),
  }))),
  ...await Promise.all(["theme-motion.css", "theme-motion.js", "motion-settings.mjs", "motion-payload.mjs"].map(async (name) => ({
    content: await fs.readFile(path.join(projectRoot, "runtime", name), "utf8"),
    paths: ["macos", "windows", "linux"].map((platform) => `${platform}/assets/${name}`),
  }))),
  {
    content: await fs.readFile(path.join(toolsRoot, "css-predicate-cache.mjs"), "utf8"),
    paths: ["macos/assets/css-predicate-cache.mjs", "windows/assets/css-predicate-cache.mjs", "linux/assets/css-predicate-cache.mjs"],
  },
  {
    // The injector runs from a packaged platform tree, so stage the same
    // contract beside the renderer assets while keeping tools/selectors.json
    // as the only editable source.
    content: selectorSource,
    paths: ["macos/assets/selectors.json", "windows/assets/selectors.json", "linux/assets/selectors.json"],
  },
  {
    content: compileSelectorTokens(sourceCss, "runtime/dream-skin.css"),
    // macOS follows the upstream generic runtime. The fork intentionally keeps
    // a richer Windows-only Internet Angel overlay in windows/assets.
    paths: ["macos/assets/dream-skin.css"],
  },
  {
    content: compileRuntime(sourceRuntime),
    paths: ["macos/assets/renderer-inject.js"],
  },
  {
    content: sourceInternetAngelExtensionCss,
    paths: [
      "macos/assets/internet-angel-extension.css",
      "windows/assets/internet-angel-extension.css",
      "linux/assets/internet-angel-extension.css",
    ],
  },
  {
    content: sourceInternetAngelExtension,
    paths: [
      "macos/assets/internet-angel-extension.js",
      "windows/assets/internet-angel-extension.js",
      "linux/assets/internet-angel-extension.js",
    ],
  },
  {
    content: sourceThemePackageValidator.replace('from "./image-metadata.mjs"', 'from "../scripts/image-metadata.mjs"'),
    paths: [
      "macos/assets/theme-package-validator.mjs",
      "windows/assets/theme-package-validator.mjs",
    ],
  },
  {
    content: sourceSafeCssValidator,
    paths: [
      "macos/assets/safe-css-validator.mjs",
      "windows/assets/safe-css-validator.mjs",
    ],
  },
  {
    content: sourceSafeCssPolicy,
    paths: [
      "macos/assets/safe-css-policy.json",
      "windows/assets/safe-css-policy.json",
    ],
  },
  {
    content: compileSafeCssFileValidator(sourceSafeCssFileValidator),
    paths: [
      "macos/scripts/validate-safe-css-file.mjs",
      "windows/scripts/validate-safe-css-file.mjs",
    ],
  },
  {
    content: sourceImageMetadata,
    paths: ["macos/scripts/image-metadata.mjs", "linux/scripts/image-metadata.mjs"],
  },
  {
    content: compileWindowsImageMetadata(sourceImageMetadata),
    paths: ["windows/scripts/image-metadata.mjs"],
  },
];

let mismatches = 0;
for (const output of outputs) {
  for (const relativePath of output.paths) {
    const outputPath = path.join(projectRoot, relativePath);
    if (checkOnly) {
      const current = await fs.readFile(outputPath).catch(() => null);
      if (!current?.equals(Buffer.from(output.content))) {
        console.error(`out-of-date=${relativePath}`);
        mismatches += 1;
      }
    } else {
      await fs.writeFile(outputPath, output.content, "utf8");
      console.log(`updated=${relativePath}`);
    }
  }
}

if (mismatches) process.exitCode = 1;
