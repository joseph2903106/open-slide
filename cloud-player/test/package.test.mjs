import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { normalizeAssetPath, readHtmlPackage, readPackage } from '../lib/package.mjs';

const HTML = '<!doctype html><html><title>Slides</title></html>';

function zipEntry({ name, content = '', type = 0, flags = 0, claimedSize }, offset) {
  const filename = Buffer.from(name);
  const bytes = Buffer.from(content);
  const size = claimedSize ?? bytes.length;
  const checksum = crc32(bytes);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(flags | 0x0800, 6);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(size, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(filename.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4);
  local.copy(central, 6, 4, 30);
  central.writeUInt32LE((type << 16) >>> 0, 38);
  central.writeUInt32LE(offset, 42);

  return {
    file: Buffer.concat([local, filename, bytes]),
    record: Buffer.concat([central, filename]),
  };
}

function zipArchive(entries) {
  const files = [];
  const records = [];
  let offset = 0;
  for (const entry of entries) {
    const { file, record } = zipEntry(entry, offset);
    files.push(file);
    records.push(record);
    offset += file.length;
  }
  const directory = Buffer.concat(records);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, directory, end]);
}

const INDEX = { name: 'index.html', content: HTML };

test('reads native ZIP files without changing paths or bytes', async () => {
  const assets = [
    { name: 'assets/', type: 0o040755 },
    { name: 'assets/投影片 1.js', content: 'export default 1' },
    { name: 'open-slide-player.json', content: '{"format":"open-slide-native-v1"}' },
  ];
  const files = await readPackage(zipArchive([INDEX, ...assets]));
  assert.deepEqual(
    [...files.keys()],
    ['index.html', 'assets/投影片 1.js', 'open-slide-player.json'],
  );
  assert.equal(files.get('index.html').toString(), HTML);
  assert.equal(files.get('assets/投影片 1.js').toString(), 'export default 1');
});

test('normalizes a common native wrapper and a toolbar snapshot entry', async () => {
  const wrapped = await readPackage(
    zipArchive([{ ...INDEX, name: 'dist/index.html' }, { name: 'dist/assets/main.js' }]),
  );
  assert.deepEqual([...wrapped.keys()], ['index.html', 'assets/main.js']);

  const snapshot = await readPackage(
    zipArchive([{ ...INDEX, name: 'jht.html' }, { name: 'assets/%E7%B4%A0%E6%9D%90%201.png' }]),
  );
  assert.deepEqual([...snapshot.keys()], ['assets/素材 1.png', 'index.html']);
  assert.equal(snapshot.get('index.html').toString(), HTML);
  assert.equal(readHtmlPackage(Buffer.from(HTML)).get('index.html').toString(), HTML);
  assert.throws(() => readHtmlPackage(Buffer.from('plain text')), { name: 'PackageError' });
});

test('rejects invalid, ambiguous, traversing, duplicate, linked and encrypted packages', async () => {
  const invalid = [
    Buffer.from('plain text'),
    zipArchive([]),
    zipArchive([
      { ...INDEX, name: 'one.html' },
      { ...INDEX, name: 'two.html' },
    ]),
    zipArchive([{ ...INDEX, name: 'assets/index.html' }, { name: 'outside.js' }]),
    zipArchive([INDEX, INDEX]),
    zipArchive([INDEX, { name: '../outside.js' }]),
    zipArchive([INDEX, { name: 'assets/%2e%2e/secret.js' }]),
    zipArchive([INDEX, { name: 'assets/a%2fb.js' }]),
    zipArchive([INDEX, { name: 'assets/a b.js' }, { name: 'assets/a%20b.js' }]),
    zipArchive([INDEX, { name: 'assets\\outside.js' }]),
    zipArchive([INDEX, { name: 'link.js', type: 0o120777, content: 'index.html' }]),
    zipArchive([INDEX, { name: 'encrypted.js', flags: 1 }]),
  ];
  for (const bytes of invalid) {
    await assert.rejects(readPackage(bytes), { name: 'PackageError' });
  }
});

test('rejects oversized entry counts and claims and corrupt entry bytes', async () => {
  const manyFiles = Array.from({ length: 1024 }, (_, index) => ({ name: `${index}.js` }));
  await assert.rejects(readPackage(zipArchive([INDEX, ...manyFiles])), /1024 entries/);

  const oversized = { name: 'huge.js', claimedSize: 65 * 1024 * 1024 };
  await assert.rejects(readPackage(zipArchive([INDEX, oversized])), /64 MiB/);

  const corrupt = zipArchive([INDEX]);
  corrupt[30 + INDEX.name.length + 2] ^= 0xff;
  await assert.rejects(readPackage(corrupt), /corrupted file/);
});

test('validates decoded asset path segments', () => {
  assert.equal(normalizeAssetPath(['assets', '投影片 1.js']), 'assets/投影片 1.js');
  for (const segments of [['..'], ['a', ''], ['a/b'], ['a\\b'], ['a%2fb'], ['a\u0000b']]) {
    assert.equal(normalizeAssetPath(segments), null);
  }
});
