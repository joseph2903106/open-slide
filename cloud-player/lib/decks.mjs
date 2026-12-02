import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { check, HttpError, idPattern } from './http.mjs';
import { MAX_PACKAGE_BYTES, PackageError, readHtmlPackage, readPackage } from './package.mjs';

const maxResponse = 5 * 1024 * 1024;
const nativeMarker = 'open-slide-player.json';
const formats = new Set(['zip', 'html']);
const deckKey = (id) => `decks/${id}.json`;
const stagedKey = (id, versionId) => `staged/${id}/${versionId}`;
const assetKey = (id, versionId, storageId, name) =>
  `content/${id}/${versionId}/${storageId}/${name}`;
const packageKey = (id, versionId, storageId, format) =>
  `packages/${id}/${versionId}/${storageId}/original.${format}`;
const scopedBase = (id, versionId) => `/content/${id}/${versionId}/`;
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.vtt': 'text/vtt; charset=utf-8',
};

const contentType = (filename) =>
  mime[extname(filename).toLowerCase()] ?? 'application/octet-stream';
const isMedia = (filename) => /^(audio|video)\//.test(contentType(filename));

function metadata(input, previous) {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  check(title.length > 0 && title.length <= 120, 400, '請輸入 1 至 120 字的簡報名稱。');
  const { classification } = input;
  check(['company', 'confidential'].includes(classification), 400, '請選擇簡報分級。');
  check(
    previous !== 'confidential' || classification === 'confidential',
    409,
    '機密簡報不能改成公司一般簡報。',
  );
  return { title, classification };
}

function publishedEntry(files, base) {
  const index = files.get('index.html').toString();
  if (!files.has(nativeMarker)) {
    check(
      !/<script\b[^>]*\bsrc=["']\/?assets\//i.test(index),
      422,
      '原生 Open Slide ZIP 請用播放器的打包工具產生。',
    );
    return 'index.html';
  }
  let manifest;
  try {
    manifest = JSON.parse(files.get(nativeMarker));
  } catch {
    throw new HttpError(422, '無法解析原生簡報發佈資訊。');
  }
  check(
    manifest?.format === 'open-slide-native-v1' &&
      manifest.base === base &&
      typeof manifest.entry === 'string' &&
      /^s\/[A-Za-z0-9_-]+\/embed$/.test(manifest.entry) &&
      index.includes(`src="${base}assets/`),
    422,
    '原生 ZIP 的版本路徑與這次發布的路徑不同。',
  );
  files.delete(nativeMarker);
  return manifest.entry;
}

async function readStaged(store, deck, pending) {
  const staged = await store.object(
    stagedKey(deck.id, pending.versionId),
    `bytes=0-${MAX_PACKAGE_BYTES}`,
  );
  check(staged?.Body, 409, '請先上傳簡報檔。');
  const bytes = Buffer.from(await staged.Body.transformToByteArray());
  check(bytes.length > 0 && bytes.length <= MAX_PACKAGE_BYTES, 413, '簡報檔超過上傳大小限制。');
  try {
    const files = pending.format === 'html' ? readHtmlPackage(bytes) : await readPackage(bytes);
    return { bytes, files };
  } catch (error) {
    if (!(error instanceof PackageError)) throw error;
    throw new HttpError(422, '無法讀取簡報檔。請使用 Open Slide 匯出的 HTML 或 ZIP。');
  }
}

const writeInBatches = async (items, action, batch = 8) => {
  for (let offset = 0; offset < items.length; offset += batch) {
    await Promise.all(items.slice(offset, offset + batch).map(action));
  }
};

export function createDecks(store, clock = Date.now) {
  async function load(id) {
    if (!idPattern.test(id)) return null;
    const entry = await store.read(deckKey(id));
    return entry && !entry.value.deletedAt ? entry : null;
  }

  async function save(state, fields) {
    const value = { ...state.value, ...fields, updatedAt: new Date(clock()).toISOString() };
    check(
      await store.put(deckKey(value.id), value, state.etag),
      409,
      '這份簡報已變更，請重新整理後再試。',
    );
    return value;
  }

  return {
    load,
    async list() {
      const ids = (await store.list('decks/'))
        .map((key) => key.slice(6, -5))
        .filter((id) => idPattern.test(id));
      const entries = [];
      await writeInBatches(ids, async (id) => {
        const state = await load(id);
        if (state) entries.push(state.value);
      });
      return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async create(input) {
      const id = randomUUID();
      const value = {
        id,
        ...metadata(input),
        published: null,
        pending: null,
        updatedAt: new Date(clock()).toISOString(),
      };
      check(await store.put(deckKey(id), value), 409, '暫時無法建立簡報，請重試。');
      return value;
    },
    update(state, input) {
      return save(state, metadata(input, state.value.classification));
    },
    remove(state) {
      return save(state, { deletedAt: new Date(clock()).toISOString() });
    },
    async reserve(state, { format }) {
      check(formats.has(format), 400, '請選擇 HTML 或 ZIP。');
      const versionId = randomUUID();
      const base = scopedBase(state.value.id, versionId);
      await save(state, { pending: { versionId, format } });
      return { versionId, base };
    },
    upload({ value }, versionId, size) {
      check(value.pending?.versionId === versionId, 409, '這個上傳版本已失效，請重新建立。');
      check(
        Number.isSafeInteger(size) && size > 0 && size <= MAX_PACKAGE_BYTES,
        413,
        '簡報檔大小必須在 1 byte 到 32 MiB 之間。',
      );
      return store.presign(stagedKey(value.id, versionId), size);
    },
    async publish(state, versionId, recheck) {
      const deck = state.value;
      if (deck.published?.versionId === versionId) return deck;
      check(deck.pending?.versionId === versionId, 409, '這個上傳版本已失效，請重新建立。');
      const { bytes, files } = await readStaged(store, deck, deck.pending);
      const entry = publishedEntry(files, scopedBase(deck.id, versionId));
      const storageId = randomUUID();
      for (const [name, bytes] of files) {
        check(
          bytes.length <= maxResponse || isMedia(name),
          422,
          '單一非影音檔超過 5 MiB，請縮小檔案後重新匯出。',
        );
      }
      await writeInBatches([...files], ([name, bytes]) =>
        store.putAsset(assetKey(deck.id, versionId, storageId, name), bytes),
      );
      await recheck();
      await store.putAsset(packageKey(deck.id, versionId, storageId, deck.pending.format), bytes);
      return save(state, { pending: null, published: { versionId, entry, storageId } });
    },
    async asset(deck, name, range) {
      const entry = deck.published;
      const filename = name === entry.entry ? 'index.html' : name;
      const key = assetKey(deck.id, entry.versionId, entry.storageId, filename);
      const asset = await store.object(key, boundedRange(range));
      if (!asset || asset.unsatisfiable) return asset;
      check(asset.ContentLength <= maxResponse, 413, '此影音檔需要支援分段讀取的播放器。');
      return { ...asset, contentType: contentType(filename) };
    },
  };
}

function boundedRange(input) {
  if (!input) return undefined;
  const match = /^bytes=(\d+)-(\d*)$/.exec(input);
  if (!match) {
    const suffix = /^bytes=-(\d+)$/.exec(input);
    check(suffix && Number(suffix[1]) > 0, 416, '無效的分段範圍。');
    return `bytes=-${Math.min(Number(suffix[1]), maxResponse)}`;
  }
  const start = Number(match[1]);
  const limit = start + maxResponse - 1;
  const end = match[2] ? Math.min(Number(match[2]), limit) : limit;
  check(Number.isSafeInteger(limit) && end >= start, 416, '無效的分段範圍。');
  return `bytes=${start}-${end}`;
}
