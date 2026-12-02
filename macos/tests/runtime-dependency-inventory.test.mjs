import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = (relative) => readFile(new URL(relative, root), 'utf8');

// Derive the dependencies from imports, rather than maintaining another list
// that can drift from the startup code. Whole-directory copying does not make
// an incomplete runtime safe to accept as installed or ready to publish.
for (const [platform, inventories] of [
  ['macos', [
    ['macos/menubar-app/Sources/CodexDreamSkinMenuBar/AppDelegate.swift', /requiredEngineRelativePaths\s*=\s*\[([\s\S]*?)\]/],
  ]],
  ['windows', [
    ['windows/scripts/common-windows.ps1', /\$required\s*=\s*@\(([\s\S]*?)\)/],
    ['windows/installer/build-release.ps1', /\$expectedPayloadFiles\s*=\s*@\(([\s\S]*?)\)/],
  ]],
]) {
  test(`${platform} runtime inventories require every injector asset module`, async () => {
    const injector = await read(`${platform}/scripts/injector.mjs`);
    const dependencies = [...injector.matchAll(/from\s+["']\.\.\/assets\/([^"']+\.mjs)["']/g)]
      .map((match) => `assets/${match[1]}`);
    assert.ok(dependencies.includes('assets/css-predicate-cache.mjs'));
    for (const [path, pattern] of inventories) {
      const inventory = pattern.exec(await read(path))?.[1];
      assert.ok(inventory, `${path}: required inventory not found`);
      const paths = new Set([...inventory.matchAll(/["']([^"']+)["']/g)]
        .map((match) => match[1].replaceAll('\\', '/')));
      for (const dependency of dependencies) {
        assert.ok(paths.has(dependency), `${path}: missing startup dependency ${dependency}`);
      }
    }
  });
}

test('macOS installed and packaged engines require the complete retired-theme migration', async () => {
  const app = await read('macos/menubar-app/Sources/CodexDreamSkinMenuBar/AppDelegate.swift');
  const build = await read('macos/scripts/build-menubar-app.sh');
  const mounted = await read('macos/scripts/build-dmg.sh');
  for (const asset of ['retired-theme-migration.mjs', 'retired-theme-catalog.json']) {
    assert.ok(app.includes(`"assets/${asset}"`), `installed engine must require ${asset}`);
    assert.ok(build.includes(asset), `app package must verify ${asset}`);
    assert.ok(mounted.includes(asset), `mounted DMG must verify ${asset}`);
  }
  for (const [label, source] of [['installed engine', app], ['app package', build], ['mounted DMG', mounted]]) {
    assert.ok(source.includes('migrate-retired-themes-macos.sh'), `${label} must require migration entry`);
  }
});

test('SwiftBar upgrades stage the complete packaged engine with the active plugin', async () => {
  const build = await read('macos/scripts/build-menubar-app.sh');
  const installer = await read('macos/scripts/install-menubar-macos.sh');
  const words = (text, name) =>
    text.match(new RegExp(name + '=\\(([\\s\\S]*?)\\n\\)'))[1].trim().split(/\s+/);
  const assets = await readdir(new URL('macos/assets/', root), { withFileTypes: true });
  const expected = [
    ...words(build, 'RUNTIME_SCRIPTS').map(name => 'scripts/' + name),
    ...assets.filter(entry => entry.isFile() && !entry.name.startsWith('.')).map(entry => 'assets/' + entry.name),
    'scripts/install-menubar-macos.sh', 'menubar/codex_dream_skin.10s.sh', 'VERSION',
    'presets/preset-internet-angel-default/theme.json', 'presets/preset-internet-angel-default/dream-reference.jpg',
  ];
  assert.deepEqual(words(installer, 'MENU_RUNTIME_FILES').sort(), expected.sort());
});
