import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const packager = fileURLToPath(new URL('../scripts/pack-native.mjs', import.meta.url));
const upstream = fileURLToPath(new URL('../../', import.meta.url));
const fixture = path.join(upstream, 'packages/core/e2e/fixture');
const core = path.join(upstream, 'packages/core');
const demoDependencies = path.join(upstream, 'apps/demo/node_modules');
const base = '/content/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/';

test('native packager rejects an unscoped base before loading workspace dependencies', async () => {
  await assert.rejects(run(process.execPath, [packager, '--base', '/content/public/']), {
    stderr: /Provide the reserved --base/,
  });
});

test('native packager outputs one scoped deck and leaves the author config intact', async (t) => {
  const config = path.join(core, 'dist/vite/index.js');
  const coreRequire = createRequire(path.join(core, 'package.json'));
  try {
    await readFile(config);
    coreRequire.resolve('fflate');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'MODULE_NOT_FOUND') throw error;
    t.skip('Build the upstream core with its workspace dependencies to run the native build test.');
    return;
  }

  const workspace = await mkdtemp(path.join(tmpdir(), 'open-slide-pack-test-'));
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const configFile = path.join(workspace, 'open-slide.config.ts');
  const sourceConfig = "export default { base: '/editor/', slidesDir: 'decks' };\n";
  const output = path.join(workspace, 'deck.zip');
  await symlink(demoDependencies, path.join(workspace, 'node_modules'), 'junction');
  await mkdir(path.join(workspace, 'decks'));
  await cp(path.join(fixture, 'slides/steps'), path.join(workspace, 'decks/steps'), {
    recursive: true,
  });
  await writeFile(configFile, sourceConfig);
  await writeFile(
    path.join(workspace, 'decks/.folders.json'),
    '{"folders":[{"name":"unpublished-catalog-name"}]}',
  );
  const argv = [packager, '--workspace', workspace, '--base', base, '--out', output];
  await run(process.execPath, argv);

  const { unzipSync } = coreRequire('fflate');
  const zip = unzipSync(await readFile(output));
  const decode = (bytes) => new TextDecoder().decode(bytes);
  assert.deepEqual(JSON.parse(decode(zip['open-slide-player.json'])), {
    format: 'open-slide-native-v1',
    base,
    entry: 's/steps/embed',
  });
  assert.ok(decode(zip['index.html']).includes(`${base}assets/`));
  assert.ok(Object.keys(zip).some((file) => /^assets\/steps-.+\.js$/.test(file)));
  assert.ok(
    !Object.values(zip).some((bytes) => decode(bytes).includes('unpublished-catalog-name')),
  );
  assert.equal(await readFile(configFile, 'utf8'), sourceConfig);

  await cp(path.join(fixture, 'slides/alpha'), path.join(workspace, 'decks/alpha'), {
    recursive: true,
  });
  await assert.rejects(run(process.execPath, argv), { stderr: /exactly one deck entry. Found 2./ });
});
