import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createApp } from '../lib/app.mjs';
import { sessionCookie } from '../lib/http.mjs';
import { createJhtAuthorizer } from '../lib/jht-permissions.mjs';
import { PermissionServiceError } from '../lib/permissions.mjs';

const portalOrigin = 'https://portal.example.test';
const playerOrigin = 'https://play.example.test';
const ssoOrigin = 'https://sso.example.test';
const admin = 'fixture-admin@johnsonfitness.com';
const editor = 'fixture-editor@johnsonfitness.com';
const author = 'fixture-author@johnsonfitness.com';
const viewer = 'fixture-viewer@johnsonfitness.com';
const coarseGrants = {
  [admin]: ['create', 'read', 'update', 'delete'],
  [editor]: ['create', 'read', 'update'],
  [author]: ['create', 'read'],
  [viewer]: ['read'],
};
const privateClaim = 'fixture-private-jht-claim';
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
  const issuerCodes = new Map();
  const revoked = new Set();
  const permissions = new Set();
  let permissionError = false;
  let exchangeCount = 0;
  const allow = (email, action, id = '') => permissions.add([email, action, id].join(':'));
  const disallow = (email, action, id) => permissions.delete([email, action, id].join(':'));
  const externalAuthorize = async ({ email, action, deckId = '' }) => {
    if (permissionError) throw new PermissionServiceError('unavailable');
    return permissions.has([email, action, deckId].join(':'));
  };
  externalAuthorize.many = async ({ email, action, deckIds }) => {
    const results = await Promise.all(
      deckIds.map((deckId) => externalAuthorize({ email, action, deckId })),
    );
    return new Set(deckIds.filter((_, index) => results[index]));
  };
  const sso = {
    loginUrl({ state, callbackUrl }) {
      return `${ssoOrigin}/login?${new URLSearchParams({ state, redirect_uri: callbackUrl })}`;
    },
    async exchange({ code }) {
      exchangeCount += 1;
      const email = issuerCodes.get(code);
      assert.ok(email, 'The mock company SSO accepts each valid code once');
      issuerCodes.delete(code);
      return {
        email,
        sub: email,
        jti: randomUUID(),
        iat: Math.floor(Date.now() / 1000),
        expiresAt: Date.now() + 60_000,
        permissions: JSON.stringify({
          v: 1,
          p: { openslide: [...(coarseGrants[email] ?? []), privateClaim] },
        }),
      };
    },
    async isCurrent(identity) {
      return !revoked.has(identity.email);
    },
  };
  const server = createApp({
    config: { portalOrigin, playerOrigin, allowedEmails: Object.keys(coarseGrants) },
    store,
    authorize: createJhtAuthorizer({ externalAuthorize }),
    sso,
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

  async function beginSignIn(next = '/') {
    const response = await call(`/auth/sso?${new URLSearchParams({ next })}`);
    assert.equal(response.status, 303);
    assert.match(response.headers['set-cookie'][0], /Secure; HttpOnly; SameSite=Lax/);
    const loginUrl = new URL(response.headers.location);
    assert.equal(loginUrl.origin, ssoOrigin);
    assert.equal(loginUrl.searchParams.get('redirect_uri'), `${portalOrigin}/sso/callback`);
    const state = loginUrl.searchParams.get('state');
    assert.match(state, /^[A-Za-z0-9_-]{43}$/);
    return { state, cookie: response.cookie };
  }

  function callback(email, { state, cookie }) {
    const code = randomUUID();
    issuerCodes.set(code, email);
    return call(`/sso/callback?${new URLSearchParams({ state, code })}`, { cookie });
  }

  async function signIn(email) {
    const verified = await callback(email, await beginSignIn());
    assert.equal(verified.status, 303);
    const session = verified.headers['set-cookie'].find((value) =>
      value.startsWith(`${sessionCookie}=`),
    );
    assert.match(session, /Secure; HttpOnly; SameSite=Strict/);
    return session.split(';')[0];
  }

  return {
    store,
    call,
    signIn,
    beginSignIn,
    callback,
    exchangeCount: () => exchangeCount,
    allow,
    disallow,
    revoke: (email) => revoked.add(email),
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

test('JHT SSO callback binds a one-time state to the browser and restores a safe destination', async (t) => {
  const app = await service(t);
  const next = '/decks/54bcbd35-4c70-4c18-92e4-a54a2cc26840/play';
  const attempt = await app.beginSignIn(next);
  const other = await app.beginSignIn();

  assert.equal((await app.callback(editor, { state: attempt.state })).status, 400);
  assert.equal(
    (await app.callback(editor, { state: attempt.state, cookie: other.cookie })).status,
    400,
  );
  assert.equal(app.exchangeCount(), 0);

  const verified = await app.callback(editor, attempt);
  assert.equal(verified.status, 303);
  assert.equal(verified.headers.location, next);
  assert.ok(
    verified.headers['set-cookie'].some((value) =>
      /^__Host-openslide-sso=;.*Max-Age=0$/.test(value),
    ),
  );
  assert.match(
    verified.headers['set-cookie'].find((value) => value.startsWith(`${sessionCookie}=`)),
    /Secure; HttpOnly; SameSite=Strict/,
  );
  assert.doesNotMatch(JSON.stringify(verified.headers), new RegExp(privateClaim));
  assert.doesNotMatch(verified.content, new RegExp(privateClaim));
  assert.equal((await app.callback(editor, attempt)).status, 400);
  assert.equal(app.exchangeCount(), 1);

  const outsider = await app.callback('outsider@johnsonfitness.com', other);
  assert.equal(outsider.status, 403);
  assert.ok(
    !(outsider.headers['set-cookie'] ?? []).some((value) => value.startsWith(`${sessionCookie}=`)),
  );

  const unsafeNext = await app.beginSignIn('//other.example.test/redirect');
  const safeRedirect = await app.callback(editor, unsafeNext);
  assert.equal(safeRedirect.status, 303);
  assert.equal(safeRedirect.headers.location, '/');
});

test('JHT grants protect per-deck publishing and assets through permission or identity revocation', async (t) => {
  const app = await service(t);
  assert.equal((await app.call('/api/decks', { method: 'POST', body: {} })).status, 401);
  const editorSession = await app.signIn(editor);
  const viewerSession = await app.signIn(viewer);
  assert.equal(
    (await app.call('/api/decks', { method: 'POST', cookie: viewerSession, body: {} })).status,
    403,
  );

  const id = await createDeck(app, editorSession);
  const confidential = await createDeck(app, editorSession, 'confidential');
  assert.equal((await app.call(`/decks/${id}`, { cookie: editorSession })).status, 404);

  app.allow(editor, 'update', id);
  app.allow(viewer, 'read', id);
  app.allow(viewer, 'read', confidential);
  const versionId = await publishHtml(app, editorSession, id);
  const original = [...app.store.assets.entries()].find(
    ([key]) => key.startsWith(`packages/${id}/${versionId}/`) && key.endsWith('/original.html'),
  );
  assert.deepEqual(original?.[1], packageBytes);
  const catalog = await app.call('/', { cookie: viewerSession });
  assert.match(catalog.content, new RegExp(id));
  assert.doesNotMatch(catalog.content, new RegExp(privateClaim));
  assert.equal(
    (await app.call(`/decks/${confidential}/play`, { cookie: viewerSession })).status,
    403,
  );
  assert.equal(
    (await app.call(`/api/decks/${id}`, { method: 'DELETE', cookie: viewerSession })).status,
    404,
  );
  assert.equal(
    (
      await app.call(`/api/decks/${id}`, {
        method: 'PATCH',
        cookie: editorSession,
        origin: playerOrigin,
        body: { title: 'tag', classification: 'company' },
      })
    ).status,
    403,
  );

  const play = await app.call(`/decks/${id}/play`, { cookie: viewerSession });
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
  app.allow(viewer, 'read', id);
  assert.equal((await app.call(path, { host: playerOrigin, cookie: launch.cookie })).status, 200);
  app.revoke(viewer);
  assert.equal((await app.call(path, { host: playerOrigin, cookie: launch.cookie })).status, 404);
  assert.equal(
    (await app.call(`/api/decks/${id}`, { method: 'DELETE', cookie: viewerSession })).status,
    401,
  );
});

test('four company role combinations remain bounded by exact presentation grants', async (t) => {
  const app = await service(t);
  const adminSession = await app.signIn(admin);
  const id = await createDeck(app, adminSession);
  const otherId = await createDeck(app, adminSession);
  for (const [email, actions] of Object.entries(coarseGrants)) {
    const cookie = email === admin ? adminSession : await app.signIn(email);
    for (const action of ['read', 'update', 'delete']) {
      app.allow(email, action, id);
    }
    assert.equal((await app.call(`/decks/${id}`, { cookie })).status, 200);
    assert.equal((await app.call(`/decks/${otherId}`, { cookie })).status, 404);
    assert.equal(
      (
        await app.call(`/api/decks/${id}`, {
          method: 'PATCH',
          cookie,
          body: { title: '更新標題', classification: 'company' },
        })
      ).status,
      actions.includes('update') ? 200 : 404,
    );
    assert.equal(
      (
        await app.call('/api/decks', {
          method: 'POST',
          cookie,
          body: { title: '另一份簡報', classification: 'company' },
        })
      ).status,
      actions.includes('create') ? 201 : 403,
    );
    if (!actions.includes('delete')) {
      assert.equal((await app.call(`/api/decks/${id}`, { method: 'DELETE', cookie })).status, 404);
    }
  }
  assert.equal(
    (await app.call(`/api/decks/${id}`, { method: 'DELETE', cookie: adminSession })).status,
    200,
  );
  assert.equal((await app.call(`/decks/${id}`, { cookie: adminSession })).status, 404);
});

test('authority downtime fails closed', async (t) => {
  const app = await service(t);
  const session = await app.signIn(editor);
  const id = await createDeck(app, session);
  app.allow(editor, 'update', id);
  app.failPerms();
  assert.equal((await app.call('/', { cookie: session })).status, 503);
  assert.equal(
    (await app.call(`/api/decks/${id}`, { method: 'PATCH', cookie: session, body: {} })).status,
    503,
  );
});
