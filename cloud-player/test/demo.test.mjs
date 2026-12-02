import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { builtInDemos, readDemoAsset } from '../lib/demo.mjs';

test('only known demo pages and packaged native assets resolve', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'open-slide-demo-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = pathToFileURL(`${directory}${path.sep}`);
  await mkdir(new URL('assets/', url));
  await writeFile(new URL('index.html', url), '<html>Demo</html>');
  await writeFile(new URL('assets/demo.js', url), 'export default 1');
  await writeFile(new URL('runtime.json', url), '{}');

  assert.equal(builtInDemos.length, 4);
  for (const { entry } of builtInDemos) {
    const result = await readDemoAsset(entry, url);
    assert.equal(result.contentType, 'text/html; charset=utf-8');
    assert.equal(await text(result.Body), '<html>Demo</html>');
  }
  const asset = await readDemoAsset('assets/demo.js', url);
  assert.equal(asset.contentType, 'text/javascript; charset=utf-8');
  assert.equal(await text(asset.Body), 'export default 1');
  for (const invalid of [
    's/untitled/embed',
    'runtime.json',
    'assets/../index.html',
    'assets/missing.js',
  ]) {
    assert.equal(await readDemoAsset(invalid, url), null);
  }
});
