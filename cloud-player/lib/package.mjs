import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';

export const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 1024;
const MAX_PATH_BYTES = 1024;
const MAX_SEGMENT_BYTES = 255;
const ZIP_FILE_TYPE_MASK = 0o170000;
const ZIP_REGULAR_FILE = 0o100000;
const ZIP_DIRECTORY = 0o040000;
const ENTRY_PATH = 'index.html';
const HTML_START = /^\s*(?:<!doctype\s+html\b|<html\b)/i;
const DISALLOWED_URL_CHARACTERS = /[/\\:%?#]/;

const openZip = promisify(yauzl.fromBuffer);

export class PackageError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'PackageError';
  }
}

function validPathSegment(segment) {
  return (
    typeof segment === 'string' &&
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    Buffer.byteLength(segment) <= MAX_SEGMENT_BYTES &&
    !DISALLOWED_URL_CHARACTERS.test(segment) &&
    !Array.from(segment).some((character) => {
      const code = character.codePointAt(0);
      return code < 32 || code === 127;
    })
  );
}

export function normalizeAssetPath(segments) {
  if (!Array.isArray(segments) || segments.length === 0 || !segments.every(validPathSegment)) {
    return null;
  }
  const path = segments.join('/');
  return Buffer.byteLength(path) <= MAX_PATH_BYTES ? path : null;
}

function validateInputSize(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new PackageError('The presentation package is empty or invalid.');
  }
  if (bytes.length > MAX_PACKAGE_BYTES) {
    throw new PackageError('The presentation package exceeds 32 MiB.');
  }
}

function validateHtml(bytes) {
  if (!bytes || !HTML_START.test(bytes.toString('utf8', 0, 4096))) {
    throw new PackageError('The presentation needs a valid HTML entry file.');
  }
}

export function readHtmlPackage(bytes) {
  validateInputSize(bytes);
  validateHtml(bytes);
  return new Map([[ENTRY_PATH, bytes]]);
}

function archivePath(name) {
  try {
    // The Open Slide HTML exporter uses URL pathname segments as ZIP filenames.
    return normalizeAssetPath(name.split('/').map(decodeURIComponent));
  } catch {
    return null;
  }
}

function describeEntry(entry) {
  const directory = entry.fileName.endsWith('/');
  const name = directory ? entry.fileName.slice(0, -1) : entry.fileName;
  const path = archivePath(name);
  const type = (entry.externalFileAttributes >>> 16) & ZIP_FILE_TYPE_MASK;
  if (!path) throw new PackageError('The ZIP contains an invalid asset path.');
  if (entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) {
    throw new PackageError('The ZIP contains an encrypted or unsupported entry.');
  }
  if (type !== 0 && type !== (directory ? ZIP_DIRECTORY : ZIP_REGULAR_FILE)) {
    throw new PackageError('The ZIP contains a link or unsupported file type.');
  }
  if (directory && entry.uncompressedSize !== 0) {
    throw new PackageError('The ZIP directory entry contains file content.');
  }
  return { path, directory };
}

async function readEntry(zip, entry) {
  const openStream = promisify(zip.openReadStream.bind(zip));
  const stream = await openStream(entry);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (crc32(bytes) !== entry.crc32) {
    throw new PackageError('The ZIP contains a corrupted file.');
  }
  return bytes;
}

function collectEntries(zip) {
  const files = new Map();
  const entries = new Set();
  let expandedBytes = 0;

  async function handleEntry(entry) {
    const { path, directory } = describeEntry(entry);
    if (entries.has(path)) throw new PackageError('The ZIP contains duplicate asset paths.');
    entries.add(path);
    expandedBytes += entry.uncompressedSize;
    if (expandedBytes > MAX_EXPANDED_BYTES) {
      throw new PackageError('The uncompressed presentation exceeds 64 MiB.');
    }
    if (!directory) files.set(path, await readEntry(zip, entry));
  }

  return new Promise((resolve, reject) => {
    zip.once('error', reject);
    zip.once('end', () => resolve(files));
    zip.on('entry', (entry) => {
      handleEntry(entry)
        .then(() => zip.readEntry())
        .catch(reject);
    });
    zip.readEntry();
  });
}

function selectRoot(files) {
  if (files.has(ENTRY_PATH)) return files;
  const paths = Array.from(files.keys());
  const [wrapper] = paths[0]?.split('/') ?? [];
  const prefix = `${wrapper}/`;
  if (files.has(`${prefix}${ENTRY_PATH}`) && paths.every((path) => path.startsWith(prefix))) {
    return new Map(Array.from(files, ([path, bytes]) => [path.slice(prefix.length), bytes]));
  }
  const snapshots = paths.filter((path) => !path.includes('/') && path.endsWith('.html'));
  if (snapshots.length === 1) {
    const [snapshot] = snapshots;
    files.set(ENTRY_PATH, files.get(snapshot));
    files.delete(snapshot);
  }
  return files;
}

export async function readPackage(bytes) {
  validateInputSize(bytes);
  let zip;
  try {
    zip = await openZip(bytes, {
      autoClose: false,
      lazyEntries: true,
      strictFileNames: true,
      validateEntrySizes: true,
    });
    if (zip.entryCount > MAX_ENTRIES) {
      throw new PackageError('The ZIP contains more than 1024 entries.');
    }
    const files = selectRoot(await collectEntries(zip));
    validateHtml(files.get(ENTRY_PATH));
    return files;
  } catch (error) {
    if (error instanceof PackageError) throw error;
    throw new PackageError('The presentation ZIP is invalid or could not be read.', {
      cause: error,
    });
  } finally {
    zip?.close();
  }
}
