import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createApp } from '../lib/app.mjs';
import { PermissionServiceError } from '../lib/permissions.mjs';

const portalOrigin = 'https://portal.example.test';
const playerOrigin = 'https://play.example.test';
const editor = 'editor@example.test';
const viewer = 'viewer@example.test';
const packageBytes = Buffer.from('<!doctype html><html><h1>季度簡報</h1></html>');

function memoryStore() {
  const items = new Map();
  const assets = new Map();
  let revision = 0;
  return {
    assets,
    async read(key) {
      return items.get(key) ?? null;
    },
    async put(key, value, expected) {
      if (items.get(key)?.etag !== expected) return false;
      items.set(key, { value, etag: String(++revision) });
      return true;
    },
    async remove(key) {
      items.delete(key);
    },
    async list(prefix) {
      return [...items.keys()].filter((key) => key.startsWith(prefix));
    },
    async presign(key) {
      return { url: 'https://uploads.example.test', fields: { key } };
    },
    async putAsset(key, bytes) {
      assets.set(key, bytes);
    },
    async object(key, range) {
      const bytes = assets.get(key);
      if (!bytes) return null;
      const body = Readable.from([bytes]);
      body.transformToByteArray = async () => bytes;
      return { Body: body, ContentLength: bytes.length, range };
    },
  };
}

async function service(t) {
  const store = memoryStore();
  const mail = new Map();
  const permissions = new Set();
  let permissionError = false;
  const allow = (email, action, id = '') => permissions.add([email, action, id].join(':'));
  const disallow = (email, action, id) => permissions.delete([email, action, id].join(':'));
  const authorize = async ({ email, action, deckId = '' }) => {
    if (permissionError) throw new PermissionServiceError('unavailable');
    return permissions.has([email, action, deckId].join(':'));
  };
  authorize.many = async ({ email, action, deckIds }) => {
    const results = await Promise.all(
      deckIds.map((deckId) => authorize({ email, action, deckId })),
    );
    return new Set(deckIds.filter((_, index) => results[index]));
  };
  const server = createApp({
    config: { portalOrigin, playerOrigin, allowedEmails: [editor, viewer] },
    store,
    authorize,
    sendEmail: async (email, url) => {
      mail.set(email, url);
    },
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');

  const call = (path, options = {}) =>
    new Promise((resolve, reject) => {
      const { host = portalOrigin, origin = portalOrigin, method = 'GET', cookie, body } = options;
      const type =
        typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json';
      const req = request(
        {
          path,
          method,
          hostname: '127.0.0.1',
          port: server.address().port,
          headers: {
            host: new URL(host).host,
            origin,
            ...(cookie ? { cookie } : {}),
            ...(body === undefined ? {} : { 'content-type': type }),
          },
        },
        async (res) => {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          const content = Buffer.concat(chunks).toString();
          resolve({
            status: res.statusCode,
            headers: res.headers,
            content,
            cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
            json: () => JSON.parse(content),
          });
        },
      );
      req.on('error', reject);
      req.end(body === undefined || typeof body === 'string' ? body : JSON.stringify(body));
    });

  async function magicLink(email, next = '/') {
    assert.equal(
      (await call('/api/auth/request', { method: 'POST', body: { email, next } })).status,
      202,
    );
    return mail.get(email);
  }
  async function signIn(email) {
    const link = await magicLink(email);
    const { hash } = new URL(link);
    const body = hash.slice(1);
    const verified = await call('/auth/verify', { method: 'POST', body });
    assert.equal(verified.status, 303);
    assert.match(verified.headers['set-cookie'][0], /Secure; HttpOnly; SameSite=Strict/);
    assert.equal((await call('/auth/verify', { method: 'POST', body })).status, 400);
    return verified.cookie;
  }

  return {
    store,
    call,
    signIn,
    magicLink,
    allow,
    disallow,
    failPerms: () => {
      permissionError = true;
    },
  };
}

async function createDeck(app, author, classification = 'company') {
  const response = await app.call('/api/decks', {
    method: 'POST',
    cookie: author,
    body: { title: '個別授權簡報', classification },
  });
  assert.equal(response.status, 201);
  return response.json().id;
}

async function publishHtml(app, author, id) {
  const api = `/api/decks/${id}/versions`;
  const reserve = await app.call(api, { method: 'POST', cookie: author, body: { format: 'html' } });
  assert.equal(reserve.status, 201);
  const { versionId } = reserve.json();
  const upload = await app.call(`${api}/${versionId}/upload`, {
    method: 'POST',
    cookie: author,
    body: { size: packageBytes.length },
  });
  assert.equal(upload.status, 200);
  app.store.assets.set(upload.json().fields.key, packageBytes);
  const publish = await app.call(`${api}/${versionId}/publish`, {
    method: 'POST',
    cookie: author,
    body: {},
  });
  assert.equal(publish.status, 200);
  return versionId;
}

test('magic link allowlist and separate per-deck grants for publishing and protected assets', async (t) => {
  const app = await service(t);
  assert.equal(await app.magicLink('outsider@example.test'), undefined);
  assert.equal((await app.call('/api/decks', { method: 'POST', body: {} })).status, 401);
  const author = await app.signIn(editor);
  const reader = await app.signIn(viewer);
  assert.equal(
    (await app.call('/api/decks', { method: 'POST', cookie: author, body: {} })).status,
    403,
  );

  app.allow(editor, 'create');
  const id = await createDeck(app, author);
  const confidential = await createDeck(app, author, 'confidential');
  assert.equal((await app.call(`/decks/${id}`, { cookie: author })).status, 404);

  app.allow(editor, 'update', id);
  app.allow(viewer, 'read', id);
  app.allow(viewer, 'read', confidential);
  const versionId = await publishHtml(app, author, id);
  const original = [...app.store.assets.entries()].find(
    ([key]) => key.startsWith(`packages/${id}/${versionId}/`) && key.endsWith('/original.html'),
  );
  assert.deepEqual(original?.[1], packageBytes);
  assert.match((await app.call('/', { cookie: reader })).content, new RegExp(id));
  assert.equal((await app.call(`/decks/${confidential}/play`, { cookie: reader })).status, 403);
  assert.equal(
    (await app.call(`/api/decks/${id}`, { method: 'DELETE', cookie: reader })).status,
    404,
  );
  assert.equal(
    (
      await app.call(`/api/decks/${id}`, {
        method: 'PATCH',
        cookie: author,
        origin: playerOrigin,
        body: { title: 'tag', classification: 'company' },
      })
    ).status,
    403,
  );

  const play = await app.call(`/decks/${id}/play`, { cookie: reader });
  assert.equal(play.status, 200);
  const token = play.content.match(/name="token" value="([A-Za-z0-9_-]+)"/)[1];
  const launchAction = { method: 'POST', host: playerOrigin, body: `token=${token}` };
  const launch = await app.call('/launch', launchAction);
  assert.equal(launch.status, 303);
  assert.match(launch.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  assert.equal((await app.call('/launch', launchAction)).status, 404);
  const path = `/content/${id}/${versionId}/index.html`;
  assert.equal((await app.call(path, { host: playerOrigin })).status, 404);
  assert.equal((await app.call(path, { cookie: launch.cookie })).status, 404);
  const actual = await app.call(path, { host: playerOrigin, cookie: launch.cookie });
  assert.equal(actual.status, 200);
  assert.equal(
    (
      await app.call(path.replace('index.html', 'original.html'), {
        host: playerOrigin,
        cookie: launch.cookie,
      })
    ).status,
    404,
  );
  assert.equal(actual.content, packageBytes.toString());
  assert.match(
    actual.headers['content-security-policy'],
    /sandbox allow-scripts allow-same-origin/,
  );
  assert.equal(actual.headers['cache-control'], 'private, no-store');
  app.disallow(viewer, 'read', id);
  assert.equal((await app.call(path, { host: playerOrigin, cookie: launch.cookie })).status, 404);
});

test('authority downtime fails closed', async (t) => {
  const app = await service(t);
  const session = await app.signIn(editor);
  app.failPerms();
  assert.equal((await app.call('/', { cookie: session })).status, 503);
  assert.equal(
    (await app.call('/api/decks', { method: 'POST', cookie: session, body: {} })).status,
    503,
  );
});
