import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { normalizeAssetPath } from './package.mjs';

export const demoBase = '/demo/';
export const demoDeckId = 'edba7ef8-20b7-4e7a-91d1-43fd90870693';
export const demoVersionId = '486c9ea7-1553-4f7d-b323-4270ccc77bfc';

export const builtInDemos = Object.freeze(
  [
    ['papercut-zine-fest', 'Papercut Zine Fest 2027'],
    ['arden-footbridge-review', 'Arden Street Footbridge — 60% Design Review'],
    ['stackyard-cli-launch', 'Stackyard CLI 2.0 — Launch'],
    ['selene-4-mission-brief', 'SELENE-4 Flight Readiness Briefing'],
  ].map(([slug, title]) => Object.freeze({ slug, title, entry: `s/${slug}/embed` })),
);

const demoDirectory = new URL('../demo/', import.meta.url);
const demoEntries = new Set(builtInDemos.map(({ entry }) => entry));
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export async function readDemoAsset(name, directory = demoDirectory) {
  if (typeof name !== 'string') return null;
  const filename = demoEntries.has(name) ? 'index.html' : normalizeAssetPath(name.split('/'));
  if (!filename || (filename !== 'index.html' && !filename.startsWith('assets/'))) return null;
  const contentType = mime[extname(filename)];
  if (!contentType) return null;
  const file = new URL(filename.split('/').map(encodeURIComponent).join('/'), directory);
  try {
    const entry = await stat(file);
    if (!entry.isFile()) return null;
    return { Body: createReadStream(file), ContentLength: entry.size, contentType };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}
