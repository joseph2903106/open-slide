import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../lib/app.mjs';
import { playbackCookie } from '../lib/auth.mjs';
import { demoDeckId, demoVersionId } from '../lib/demo.mjs';
import { sessionCookie } from '../lib/http.mjs';
import { JhtSignInError } from '../lib/jht-sso.mjs';

const portalOrigin = 'https://slide.example.test';
const portalHost = new URL(portalOrigin).host;
const portalProxyHost = 'viewer.dexample.amplifyapp.com';
const playerOrigin = 'https://slide-play.example.test';
const playerHost = new URL(playerOrigin).host;
const email = 'fixture-viewer@johnsonfitness.com';
const validToken = 'fixture.valid.signature';
const expiredToken = 'fixture.expired.signature';
const unverifiedToken = 'fixture.unverified.signature';
const revokedToken = 'fixture.revoked.signature';
const demoSlug = 'stackyard-cli-launch';
const demoEntry = `/demo/s/${demoSlug}/embed`;
const privateDeckId = '54bcbd35-4c70-4c18-92e4-a54a2cc26840';
const verifiedCookie = `sso_token=${validToken.replaceAll('.', '%2E')}`;

function memoryStore() {
  const items = new Map();
  let revision = 0;
  return {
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
    async list() {
      assert.fail('Demo-only mode must not enumerate private S3 decks');
    },
  };
}

async function edgeViewer(t) {
  const checkedTokens = [];
  const clock = () => 60_000;
  const sso = {
    async verifyIdToken(token) {
      checkedTokens.push(token);
      if (token === unverifiedToken) throw new JhtSignInError(403, 'Email must be verified');
      if (token !== validToken && token !== revokedToken) {
        throw new JhtSignInError(401, 'The sign-in token is invalid or expired');
      }
      return { email, sub: 'fixture-subject', jti: token, expiresAt: clock() + 60_000 };
    },
    async isCurrent({ jti }) {
      return jti !== revokedToken;
    },
  };
  const server = createApp({
    config: {
      authMode: 'edge',
      portalOrigin,
      portalProxyHost,
      playerOrigin,
      allowedEmails: [email],
      companyAccessReady: false,
      accessPending: false,
    },
    store: memoryStore(),
    authorize() {
      assert.fail('Demo-only mode must not use private deck permissions');
    },
    sso,
    clock,
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');

  function call(path, { host = portalHost, method = 'GET', headers, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          path,
          method,
          hostname: '127.0.0.1',
          port: server.address().port,
          headers: { host, ...headers },
        },
        async (res) => {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            content: Buffer.concat(chunks).toString(),
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  return { call, checkedTokens };
}

test('JHT gateway cookie opens the official demo catalog on the portal and rewritten Amplify host', async (t) => {
  const { call, checkedTokens } = await edgeViewer(t);
  for (const host of [portalHost, portalProxyHost]) {
    const page = await call('/', { host, headers: { cookie: verifiedCookie } });

    assert.equal(page.status, 200);
    assert.ok(page.content.includes(email));
    for (const slug of [
      demoSlug,
      'papercut-zine-fest',
      'arden-footbridge-review',
      'selene-4-mission-brief',
    ]) {
      assert.ok(page.content.includes(`href="/demos/${slug}"`), slug);
    }
    assert.doesNotMatch(page.content, /href="\/decks\//);
    assert.doesNotMatch(page.content, /fixture\.valid\.signature/);
  }
  assert.deepEqual(checkedTokens, [validToken, validToken]);

  const privatePage = await call(`/decks/${privateDeckId}`, {
    headers: { cookie: verifiedCookie },
  });
  assert.equal(privatePage.status, 404);
  assert.match(privatePage.content, /href="\/">返回簡報庫/);
  assert.doesNotMatch(privatePage.content, /\/sso\/logout/);
});

test('edge mode ignores other session sources and rejects invalid or revoked JHT tokens', async (t) => {
  const { call, checkedTokens } = await edgeViewer(t);
  const spoofedHeaders = {
    authorization: `Bearer ${validToken}`,
    'x-original-host': portalHost,
    'x-forwarded-host': portalHost,
    'x-user-email': email,
  };
  const otherToken = 'a'.repeat(43);
  const oldSession = await call('/api/decks', {
    host: portalProxyHost,
    headers: { ...spoofedHeaders, cookie: `${sessionCookie}=${otherToken}` },
  });
  assert.equal(oldSession.status, 401);
  const unknownHost = await call('/', {
    host: 'unrelated.example.test',
    headers: { ...spoofedHeaders, cookie: verifiedCookie },
  });
  assert.equal(unknownHost.status, 404);
  const shadowCookie = await call('/api/decks', {
    headers: { cookie: `sso_token=${expiredToken}; ${verifiedCookie}` },
  });
  assert.equal(shadowCookie.status, 401);
  assert.deepEqual(checkedTokens, []);

  for (const [token, status] of [
    [expiredToken, 401],
    [unverifiedToken, 403],
    [revokedToken, 401],
  ]) {
    const page = await call('/', { headers: { cookie: `sso_token=${token}` } });
    assert.equal(page.status, status);
    assert.doesNotMatch(page.content, /href="\/demos\//);
  }
  assert.deepEqual(checkedTokens, [expiredToken, unverifiedToken, revokedToken]);
});

test('a blocked JHT account can leave the 403 page via the canonical logout endpoint', async (t) => {
  const { call } = await edgeViewer(t);
  const headers = { cookie: `sso_token=${unverifiedToken}` };
  for (const host of [portalHost, portalProxyHost]) {
    for (const path of ['/', `/demos/${demoSlug}`]) {
      const page = await call(path, { host, headers });
      assert.equal(page.status, 403);
      assert.ok(page.content.includes(`href="${portalOrigin}/sso/logout">登出並重新登入`));
      assert.doesNotMatch(page.content, /href="\/"|返回簡報庫|href="\/demos\//);
    }
  }
  const privateApi = await call('/api/decks', { headers });
  assert.equal(privateApi.status, 403);
  assert.match(privateApi.headers['content-type'], /^application\/json/);
});

test('JHT demo launches only from the portal and gives the isolated player a secure cookie', async (t) => {
  const { call } = await edgeViewer(t);
  const direct = await call(demoEntry, { host: playerHost });
  assert.equal(direct.status, 404);
  const withoutGrant = await call(demoEntry, {
    host: playerHost,
    headers: { cookie: verifiedCookie },
  });
  assert.equal(withoutGrant.status, 404);

  const demo = await call(`/demos/${demoSlug}`, {
    host: portalProxyHost,
    headers: { cookie: verifiedCookie },
  });
  assert.equal(demo.status, 200);
  assert.ok(demo.content.includes(`action="${playerOrigin}/launch"`));
  const token = demo.content.match(/name="token" value="([A-Za-z0-9_-]{43})"/)?.[1];
  assert.ok(token);
  const launch = (origin) =>
    call('/launch', {
      host: playerHost,
      method: 'POST',
      headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
    });

  const wrongOrigin = await launch('https://unrelated.example.test');
  assert.equal(wrongOrigin.status, 403);
  assert.equal(wrongOrigin.headers['set-cookie'], undefined);

  const playing = await launch(portalOrigin);
  assert.equal(playing.status, 303);
  assert.equal(playing.headers.location, demoEntry);
  const [cookie] = playing.headers['set-cookie'];
  assert.ok(cookie.startsWith(`${playbackCookie(demoDeckId, demoVersionId)}=`));
  assert.match(cookie, /; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=60$/);
  assert.equal((await launch(portalOrigin)).status, 404);
});

test('edge logout returns to the JHT gateway endpoint', async (t) => {
  const { call } = await edgeViewer(t);
  const result = await call('/auth/logout', {
    host: portalProxyHost,
    method: 'POST',
    headers: { cookie: verifiedCookie, origin: portalOrigin },
  });

  assert.equal(result.status, 303);
  assert.equal(result.headers.location, '/sso/logout');
});
